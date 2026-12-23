/**
 * Extractor: Knex migrations (.ts/.js)
 *
 * Uses @typescript-eslint/typescript-estree to walk the TS AST and
 * extract SQL from knex.raw() / trx.raw() / knex.schema.raw() calls
 * in the exports.up / up() function.
 *
 * Warns on schema builder calls (createTable, alterTable, dropTable)
 * since those can't be analyzed as SQL.
 */

import type { ExtractionResult, ExtractionWarning } from '../types.js';
import { joinSqlPieces } from '../sql-pieces.js';
import { StaticStrings, collectAliases, findUninspectedUses, unwrapTypeCasts } from './static-source.js';
import type { MemberInspection } from './static-source.js';
import { readTextMigrationFile } from './file-guards.js';
import { transpileKnexSchemaCall } from './knex-transpiler.js';

interface TSNode {
  type: string;
  loc?: { start: { line: number; column: number }; end: { line: number; column: number } };
  range?: [number, number];
  [key: string]: unknown;
}

export async function extractKnexSQL(filePath: string): Promise<ExtractionResult> {
  const source = await readTextMigrationFile(filePath);
  return extractKnexSQLFromSource(source, filePath);
}

export async function extractKnexSQLFromSource(
  source: string,
  filePath = '<memory>',
): Promise<ExtractionResult> {
  const warnings: ExtractionWarning[] = [];
  const queries: string[] = [];
  const sourceRanges: Array<{ startOffset: number; endOffset: number }> = [];

  const { parse } = await import('@typescript-eslint/typescript-estree');
  let ast: TSNode;
  try {
    ast = parse(source, {
      loc: true,
      range: true,
      jsx: false,
    }) as unknown as TSNode;
  } catch (err) {
    // A syntax error in the migration source must not abort the whole batch.
    const message = err instanceof Error ? err.message : String(err);
    warnings.push({
      filePath,
      line: 1,
      column: 0,
      message: `Could not parse Knex migration source: ${message}; this file could not be analyzed`,
      unanalyzable: true,
    });
    return { sql: '', warnings };
  }

  unwrapTypeCasts(ast);
  const staticStrings = new StaticStrings(ast);
  const autoCommit = detectAutoCommit(ast);
  const upFn = findUpFunction(ast);
  if (!upFn) {
    warnings.push({
      filePath,
      line: 1,
      column: 0,
      message: 'No up() or exports.up function found in Knex migration',
      unanalyzable: true,
    });
    return { sql: '', warnings, autoCommit };
  }

  // Gap 11: track conditional depth to warn about conditional SQL
  const conditionalTypes = new Set(['IfStatement', 'ConditionalExpression', 'SwitchCase']);
  const rawFunctionNames = new Set<string>();
  const schemaNames = new Set<string>();
  let conditionalDepth = 0;
  // Whether a query call was RECOGNIZED, not whether one was successfully extracted.
  // A knex.raw(someVar) that could not be read is a found call that already warned on
  // its own line; claiming below that no raw call exists would contradict that warning
  // and inflate the unanalyzable count the coverage line is computed from.
  let foundQuery = false;
  const params = upFn.params as TSNode[] | undefined;
  const knexParam = params?.[0];
  const knexName = knexParam?.type === 'Identifier' ? (knexParam.name as string) : 'knex';

  const knexNames = new Set([knexName]);
  collectAliases(upFn, knexNames);
  const followedTransactions = collectTransactionNames(upFn, knexNames);
  const parameterNames = new Set([...knexNames, ...collectParameterNames(upFn)]);
  const inspectedCalls = new Set<TSNode>();

  // Gap 13: Transpile one schema builder call to SQL
  const inspectSchemaCall = (call: TSNode): void => {
    const method = ((call.callee as TSNode).property as TSNode).name as string;
    if (KNEX_SCHEMA_READS.has(method)) return;
    foundQuery = true;
    const loc = call.loc?.start ?? { line: 0, column: 0 };
    if (method === 'raw') {
      const text = staticStrings.text((call.arguments as TSNode[])[0]);
      if (text !== null) {
        queries.push(text.value);
        sourceRanges.push(text.range);
        return;
      }
    }
    const result = transpileKnexSchemaCall(staticStrings.withConstants(call), filePath);
    queries.push(...result.sql);
    for (let i = 0; i < result.sql.length; i++) sourceRanges.push(nodeRange(call));
    if (result.sql.length === 0 && result.warnings.length === 0) {
      warnings.push({
        filePath,
        line: loc.line,
        column: loc.column,
        message: 'Schema builder call: could not transpile to SQL',
        unanalyzable: true,
      });
    }
    warnings.push(...result.warnings);
  };

  walkNodeWithContext(upFn, {
    enter(node: TSNode) {
      if (conditionalTypes.has(node.type)) conditionalDepth++;

      if (node.type === 'VariableDeclarator') {
        trackKnexAliases(node, rawFunctionNames, schemaNames);
      }

      if (node.type !== 'CallExpression') {
        return;
      }
      if (inspectedCalls.has(node)) return;
      // defaultTo(knex.raw('now()')) is a piece of another statement, not a statement of its own.
      for (const fragment of rawFragments(node, parameterNames)) inspectedCalls.add(fragment);

      if (isRawCall(node) || isRawFunctionCall(node, rawFunctionNames)) {
        foundQuery = true;
        const args = node.arguments as TSNode[];
        if (args.length === 0) return;
        const extracted = staticStrings.text(args[0]);
        if (extracted !== null) {
          queries.push(extracted.value);
          sourceRanges.push(extracted.range);
          if (conditionalDepth > 0) {
            const loc = node.loc?.start ?? { line: 0, column: 0 };
            warnings.push({
              filePath,
              line: loc.line,
              column: loc.column,
              message: `Conditional SQL at line ${loc.line}, statement may or may not execute depending on runtime condition`,
              unanalyzable: true,
            });
          }
        } else {
          const loc = args[0].loc?.start ?? { line: 0, column: 0 };
          warnings.push({
            filePath,
            line: loc.line,
            column: loc.column,
            message: 'Dynamic SQL: cannot statically analyze knex.raw() argument',
            unanalyzable: true,
          });
        }
      } else if (isQueryBuilderCall(node, knexNames)) {
        // knex('users').del(), knex.table('t').update(...): DML pgfence cannot see.
        foundQuery = true;
        const loc = node.loc?.start ?? { line: 0, column: 0 };
        warnings.push({
          filePath,
          line: loc.line,
          column: loc.column,
          message: 'Knex query builder call detected: pgfence can only analyze knex.raw() and knex.schema calls, any INSERT/UPDATE/DELETE it runs was not analyzed',
          unanalyzable: true,
        });
      } else {
        const chain = schemaBuilderChain(node, schemaNames);
        if (chain === null) return;
        for (const call of chain) {
          inspectedCalls.add(call);
          inspectSchemaCall(call);
        }
      }
    },
    leave(node: TSNode) {
      if (conditionalTypes.has(node.type)) conditionalDepth--;
    },
  });

  const handles = new Set([...knexNames, ...schemaNames, ...rawFunctionNames]);
  const inspect = (member: string, access: TSNode, parent: TSNode | undefined): MemberInspection => {
    const owner = (access.object as TSNode | undefined)?.name as string | undefined;
    if (owner !== undefined && schemaNames.has(owner)) return 'called';
    if (member === 'transaction') return followedTransactions.has(access) ? 'always' : 'never';
    if (member === 'client') return isClientSetting(access, parent) ? 'always' : 'never';
    // knex.select(knex.raw('create_hypertable(...)')) runs the function.
    if (member === 'select') return parent?.type === 'CallExpression' && !containsRawCall(parent.arguments) ? 'always' : 'never';
    if (KNEX_HARMLESS_MEMBERS.has(member) || /^(?:where|andWhere|orWhere)/.test(member)) return 'always';
    return KNEX_FOLLOWED_MEMBERS.has(member) ? 'called' : 'never';
  };
  for (const use of findUninspectedUses(upFn, handles, inspect)) {
    foundQuery = true;
    warnings.push({
      filePath,
      line: use.line,
      column: use.column,
      message: `${use.description}: any SQL it runs was not analyzed, manual review required`,
      unanalyzable: true,
    });
  }

  // Trust Contract: an up() that yielded no recognized query call is not an empty
  // migration, it is SQL pgfence could not see. Surfacing it as unanalyzable keeps it
  // out of a [SAFE] report and inside the --unknown warn/block policy. Sequelize has
  // had this guard since its extractor landed; these three did not.
  //
  // Keyed on foundQuery, exactly as sequelize is, and NOT on queries.length: a file
  // whose only raw() call is dynamic already carries a warning naming that line, and a
  // second warning saying no call was found would be factually false and would double
  // count that one statement in the coverage denominator.
  if (!foundQuery) {
    warnings.push({
      filePath,
      line: 1,
      column: 0,
      message: 'No knex.raw() or schema builder calls found in Knex migration up(); any SQL it runs was not analyzed',
      unanalyzable: true,
    });
  }

  return { sql: joinSqlPieces(queries), warnings, autoCommit, sourceRanges, sourceText: source, statements: queries };
}

function findUpFunction(ast: TSNode): TSNode | null {
  let result: TSNode | null = null;
  walkNode(ast, (node: TSNode) => {
    if (result) return;
    // export async function up(knex) { ... }
    if (node.type === 'FunctionDeclaration') {
      const id = node.id as TSNode | null;
      if (id?.type === 'Identifier' && (id.name as string) === 'up') {
        result = node;
      }
    }
    // export const up = async (knex) => { ... } OR export const up = async function(knex) { ... }
    if (node.type === 'VariableDeclarator') {
      const id = node.id as TSNode | null;
      const init = node.init as TSNode | null;
      if (
        id?.type === 'Identifier' &&
        (id.name as string) === 'up' &&
        init &&
        (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')
      ) {
        result = init;
      }
    }
    // exports.up = async function(...)
    if (node.type === 'AssignmentExpression') {
      const left = node.left as TSNode;
      if (
        left?.type === 'MemberExpression' &&
        (left.object as TSNode)?.type === 'Identifier' &&
        ((left.object as TSNode).name as string) === 'exports' &&
        (left.property as TSNode)?.type === 'Identifier' &&
        ((left.property as TSNode).name as string) === 'up'
      ) {
        result = node.right as TSNode;
      }
    }
    // module.exports.up = ...
    if (node.type === 'AssignmentExpression') {
      const left = node.left as TSNode;
      const right = node.right as TSNode;
      if (
        left?.type === 'MemberExpression' &&
        (left.object as TSNode)?.type === 'MemberExpression'
      ) {
        const outerObj = left.object as TSNode;
        if (
          (outerObj.object as TSNode)?.type === 'Identifier' &&
          ((outerObj.object as TSNode).name as string) === 'module' &&
          (outerObj.property as TSNode)?.type === 'Identifier' &&
          ((outerObj.property as TSNode).name as string) === 'exports' &&
          (left.property as TSNode)?.type === 'Identifier' &&
          ((left.property as TSNode).name as string) === 'up'
        ) {
          result = node.right as TSNode;
        }
      }
      if (
        left?.type === 'MemberExpression' &&
        (left.object as TSNode)?.type === 'Identifier' &&
        ((left.object as TSNode).name as string) === 'module' &&
        (left.property as TSNode)?.type === 'Identifier' &&
        ((left.property as TSNode).name as string) === 'exports' &&
        right?.type === 'ObjectExpression'
      ) {
        const props = right.properties as TSNode[] | undefined;
        for (const prop of props ?? []) {
          if (prop.type !== 'Property') continue;
          const key = prop.key as TSNode;
          const value = prop.value as TSNode;
          if (key?.type === 'Identifier' && key.name === 'up' &&
            (value.type === 'FunctionExpression' || value.type === 'ArrowFunctionExpression')) {
            result = value;
          }
        }
      }
    }
  });
  return result;
}

function detectAutoCommit(ast: TSNode): boolean {
  let autoCommit = false;

  walkNode(ast, (node: TSNode) => {
    if (autoCommit) return;

    if (node.type === 'VariableDeclarator') {
      const id = node.id as TSNode | null;
      const init = node.init as TSNode | null;
      if (id?.type === 'Identifier' && (id.name as string) === 'config' && init?.type === 'ObjectExpression') {
        if (objectHasTransactionFalse(init)) autoCommit = true;
      }
    }

    if (node.type === 'AssignmentExpression') {
      const left = node.left as TSNode;
      const right = node.right as TSNode;
      if (left?.type === 'MemberExpression') {
        const chain = memberExpressionChain(left);
        if (right?.type === 'ObjectExpression' && chain.join('.') === 'exports.config') {
          if (objectHasTransactionFalse(right)) autoCommit = true;
        }
        if (right?.type === 'ObjectExpression' && chain.join('.') === 'module.exports.config') {
          if (objectHasTransactionFalse(right)) autoCommit = true;
        }
        if (right?.type === 'Literal' && right.value === false && chain.join('.') === 'exports.config.transaction') {
          autoCommit = true;
        }
        if (right?.type === 'Literal' && right.value === false && chain.join('.') === 'module.exports.config.transaction') {
          autoCommit = true;
        }
        if (right?.type === 'ObjectExpression' && chain.join('.') === 'module.exports') {
          if (objectHasNestedConfigTransactionFalse(right)) autoCommit = true;
        }
      }
    }
  });

  return autoCommit;
}

function memberExpressionChain(node: TSNode): string[] {
  const parts: string[] = [];
  let current: TSNode | null = node;
  while (current?.type === 'MemberExpression') {
    const prop = current.property as TSNode;
    if (prop?.type === 'Identifier') {
      parts.unshift(prop.name as string);
    }
    current = current.object as TSNode;
  }
  if (current?.type === 'Identifier') {
    parts.unshift(current.name as string);
  }
  return parts;
}

function objectHasTransactionFalse(node: TSNode): boolean {
  const props = node.properties as TSNode[] | undefined;
  if (!props) return false;
  for (const prop of props) {
    if (prop.type !== 'Property') continue;
    const key = prop.key as TSNode;
    const value = prop.value as TSNode;
    if (key?.type !== 'Identifier' || (key.name as string) !== 'transaction') continue;
    if (value.type === 'Literal' && value.value === false) return true;
  }
  return false;
}

function objectHasNestedConfigTransactionFalse(node: TSNode): boolean {
  const props = node.properties as TSNode[] | undefined;
  if (!props) return false;
  for (const prop of props) {
    if (prop.type !== 'Property') continue;
    const key = prop.key as TSNode;
    if (key?.type !== 'Identifier' || (key.name as string) !== 'config') continue;
    const value = prop.value as TSNode;
    if (value.type === 'ObjectExpression' && objectHasTransactionFalse(value)) return true;
  }
  return false;
}

function isRawCall(node: TSNode): boolean {
  const callee = node.callee as TSNode;
  if (callee?.type !== 'MemberExpression') return false;
  const prop = callee.property as TSNode;
  if (prop?.type !== 'Identifier' || (prop.name as string) !== 'raw') return false;
  // knex.raw() or trx.raw()
  const obj = callee.object as TSNode;
  if (obj?.type === 'Identifier') return true;
  // knex.schema.raw()
  if (obj?.type === 'MemberExpression') {
    const innerProp = obj.property as TSNode;
    return innerProp?.type === 'Identifier' && (innerProp.name as string) === 'schema';
  }
  return false;
}

function isRawFunctionCall(node: TSNode, rawFunctionNames: Set<string>): boolean {
  const callee = node.callee as TSNode;
  return callee?.type === 'Identifier' && rawFunctionNames.has(callee.name as string);
}

function trackKnexAliases(node: TSNode, rawFunctionNames: Set<string>, schemaNames: Set<string>): void {
  const id = node.id as TSNode | undefined;
  const init = node.init as TSNode | undefined;
  if (!id || !init) return;

  if (id.type === 'Identifier' && isRawMember(init)) {
    rawFunctionNames.add(id.name as string);
    return;
  }

  if (id.type === 'Identifier' && isSchemaMember(init)) {
    schemaNames.add(id.name as string);
    return;
  }

  if (id.type === 'ObjectPattern') {
    const initIsKnexLike = init.type === 'Identifier';
    const properties = id.properties as TSNode[] | undefined;
    for (const prop of properties ?? []) {
      if (prop.type !== 'Property') continue;
      const key = prop.key as TSNode;
      const value = prop.value as TSNode;
      if (key?.type === 'Identifier' && key.name === 'raw' && value?.type === 'Identifier' && initIsKnexLike) {
        rawFunctionNames.add(value.name as string);
      }
      if (key?.type === 'Identifier' && key.name === 'schema' && value?.type === 'Identifier' && initIsKnexLike) {
        schemaNames.add(value.name as string);
      }
    }
  }
}

function isRawMember(node: TSNode): boolean {
  if (node.type !== 'MemberExpression') return false;
  const prop = node.property as TSNode;
  return prop?.type === 'Identifier' && prop.name === 'raw';
}

function isSchemaMember(node: TSNode): boolean {
  if (node.type !== 'MemberExpression') return false;
  const prop = node.property as TSNode;
  return prop?.type === 'Identifier' && prop.name === 'schema';
}

const KNEX_QUERY_BUILDER_MEMBERS = new Set([
  'table', 'from', 'into', 'queryBuilder', 'insert', 'update', 'del', 'delete', 'truncate', 'upsert',
]);

function isQueryBuilderCall(node: TSNode, knexNames: ReadonlySet<string>): boolean {
  const callee = node.callee as TSNode;
  // knex('users')
  if (callee?.type === 'Identifier') return knexNames.has(callee.name as string);
  // knex.table('users'), knex.from('users'), ...
  if (callee?.type !== 'MemberExpression') return false;
  const obj = callee.object as TSNode;
  const prop = callee.property as TSNode;
  return obj?.type === 'Identifier' && knexNames.has(obj.name as string) &&
    prop?.type === 'Identifier' && KNEX_QUERY_BUILDER_MEMBERS.has(prop.name as string);
}

/** Schema builder methods that only read the catalog. */
const KNEX_SCHEMA_READS = new Set(['hasTable', 'hasColumn']);

/** Members of the knex handle that are looked at above when they are called. */
const KNEX_FOLLOWED_MEMBERS = new Set(['()', 'raw', 'schema', ...KNEX_QUERY_BUILDER_MEMBERS]);

/** Members that build an expression, end a transaction or describe the connection. */
const KNEX_HARMLESS_MEMBERS = new Set(['fn', 'ref', 'isTransaction', 'userParams', 'commit', 'rollback', 'isCompleted']);

/** `knex.client.config` and the like describe the connection; `knex.client.query()` runs SQL. */
function isClientSetting(access: TSNode, parent: TSNode | undefined): boolean {
  return parent?.type === 'MemberExpression' && parent.object === access &&
    ['config', 'version', 'dialect', 'driverName'].includes((parent.property as TSNode).name as string);
}

function isFunctionNode(node: TSNode | undefined): boolean {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

/** The first argument of every callback: a table builder, a transaction, a join clause. */
function collectParameterNames(root: TSNode): Set<string> {
  const names = new Set<string>();
  walkNode(root, (node) => {
    const param = isFunctionNode(node) || node === root ? (node.params as TSNode[] | undefined)?.[0] : undefined;
    if (param?.type === 'Identifier') names.add(param.name as string);
  });
  return names;
}

/** The calls of `knex.schema.a(...).b(...)` in the order they run, or null for any other call. */
function schemaBuilderChain(node: TSNode, schemaNames: ReadonlySet<string>): TSNode[] | null {
  const calls: TSNode[] = [];
  let current: TSNode | undefined = node;
  while (current?.type === 'CallExpression') {
    const callee = current.callee as TSNode;
    const property = callee?.type === 'MemberExpression' ? (callee.property as TSNode) : undefined;
    if (property?.type !== 'Identifier') return null;
    // A promise continuation is not a schema change.
    if (!['then', 'catch', 'finally'].includes(property.name as string)) calls.unshift(current);
    current = callee.object as TSNode;
  }
  const isSchema = current?.type === 'Identifier'
    ? schemaNames.has(current.name as string)
    : current !== undefined && isSchemaMember(current);
  return isSchema && calls.length > 0 ? calls : null;
}

/**
 * Adds the handle of every transaction: the parameter of `knex.transaction(async (trx) => ...)` and
 * the variable of `const trx = await knex.transaction()`. Returns the `knex.transaction` nodes that
 * were followed; for any other form the statements inside are not visible.
 */
function collectTransactionNames(root: TSNode, names: Set<string>): Set<TSNode> {
  const followed = new Set<TSNode>();
  const transactionCall = (node: TSNode | null | undefined): TSNode | null => {
    const call = node?.type === 'AwaitExpression' ? (node.argument as TSNode) : node;
    const callee = call?.type === 'CallExpression' ? (call.callee as TSNode) : undefined;
    return call && callee?.type === 'MemberExpression' && (callee.property as TSNode)?.name === 'transaction' ? call : null;
  };
  walkNode(root, (node) => {
    if (node.type === 'VariableDeclarator') {
      const call = transactionCall(node.init as TSNode | null);
      const id = node.id as TSNode;
      if (call && id.type === 'Identifier' && !isFunctionNode((call.arguments as TSNode[])[0])) {
        names.add(id.name as string);
        followed.add(call.callee as TSNode);
      }
      return;
    }
    const call = transactionCall(node.type === 'CallExpression' ? node : null);
    const callback = (call?.arguments as TSNode[] | undefined)?.[0];
    if (!call || !isFunctionNode(callback)) return;
    const param = (callback?.params as TSNode[])[0] as TSNode | undefined;
    if (param && param.type !== 'Identifier') return;
    if (param) names.add(param.name as string);
    followed.add(call.callee as TSNode);
  });
  return followed;
}

/** Builder methods that take a raw SQL expression as part of their own statement. */
const KNEX_EXPRESSION_METHODS = new Set([
  'defaultTo', 'select', 'where', 'andWhere', 'orWhere', 'whereIn', 'insert', 'update', 'orderBy', 'groupBy',
  'join', 'leftJoin', 'on', 'from', 'with', 'index', 'unique', 'specificType', 'having',
]);

/** The name a call chain starts from: `knex` in `knex('users').where(...)`, or `this`. */
function chainRoot(node: TSNode): string | null {
  let current: TSNode | undefined = node;
  while (current?.type === 'CallExpression' || current?.type === 'MemberExpression') {
    current = (current.type === 'CallExpression' ? current.callee : current.object) as TSNode;
  }
  if (current?.type === 'ThisExpression') return 'this';
  return current?.type === 'Identifier' ? (current.name as string) : null;
}

function containsRawCall(node: unknown): boolean {
  let found = false;
  walkNode(node, (inner) => {
    if (inner.type === 'CallExpression' && isRawCall(inner)) found = true;
  });
  return found;
}

function rawFragments(node: TSNode, parameterNames: ReadonlySet<string>): TSNode[] {
  const callee = node.callee as TSNode;
  if (callee?.type !== 'MemberExpression') return [];
  const method = (callee.property as TSNode)?.name as string | undefined;
  if (method === undefined || !KNEX_EXPRESSION_METHODS.has(method)) return [];
  // Array.from(names, () => knex.raw(...)) has the name of a builder method, but is not one.
  const root = chainRoot(node);
  if (root !== 'this' && (root === null || !parameterNames.has(root))) return [];
  const found: TSNode[] = [];
  const collect = (inner: unknown): void => {
    if (Array.isArray(inner)) {
      inner.forEach(collect);
      return;
    }
    if (!inner || typeof inner !== 'object' || isFunctionNode(inner as TSNode)) return;
    const child = inner as TSNode;
    if (child.type === 'CallExpression' && isRawCall(child)) found.push(child);
    for (const [key, value] of Object.entries(child)) {
      if (key !== 'parent' && key !== 'loc' && key !== 'range') collect(value);
    }
  };
  collect(node.arguments);
  return found;
}

function nodeRange(node: TSNode): { startOffset: number; endOffset: number } {
  if (!node.range) return { startOffset: 0, endOffset: 0 };
  return { startOffset: node.range[0], endOffset: node.range[1] };
}

function walkNode(node: unknown, visitor: (n: TSNode) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walkNode(child, visitor);
    return;
  }
  const n = node as TSNode;
  if (n.type) visitor(n);
  for (const key of Object.keys(n)) {
    if (key === 'parent') continue;
    const val = n[key];
    if (val && typeof val === 'object') {
      walkNode(val, visitor);
    }
  }
}

function walkNodeWithContext(
  node: unknown,
  visitor: { enter: (n: TSNode) => void; leave: (n: TSNode) => void },
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walkNodeWithContext(child, visitor);
    return;
  }
  const n = node as TSNode;
  if (n.type) visitor.enter(n);
  for (const key of Object.keys(n)) {
    if (key === 'parent') continue;
    const val = n[key];
    if (val && typeof val === 'object') {
      walkNodeWithContext(val, visitor);
    }
  }
  if (n.type) visitor.leave(n);
}
