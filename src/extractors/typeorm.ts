/**
 * Extractor: TypeORM migrations (.ts)
 *
 * Uses @typescript-eslint/typescript-estree to walk the TS AST and
 * extract SQL from queryRunner.query() calls in the up() method.
 *
 * Never uses regex. Warns on dynamic SQL, never silently ignores it.
 */

import type { ExtractionResult, ExtractionWarning } from '../types.js';
import { readTextMigrationFile } from './file-guards.js';
import { joinSqlPieces } from '../sql-pieces.js';
import { StaticStrings, findUninspectedUses, unwrapTypeCasts } from './static-source.js';
import type { MemberInspection } from './static-source.js';

interface TSNode {
  type: string;
  loc?: { start: { line: number; column: number }; end: { line: number; column: number } };
  range?: [number, number];
  [key: string]: unknown;
}

interface UpMethodInfo {
  body: TSNode;
  paramName: string;
  autoCommit: boolean;
}

const TYPEORM_BUILDER_METHODS = new Set([
  // Table operations
  'createTable', 'dropTable', 'renameTable', 'clearTable',
  // Column operations (singular + plural)
  'addColumn', 'addColumns',
  'dropColumn', 'dropColumns',
  'changeColumn', 'changeColumns',
  'renameColumn',
  // Index operations (singular + plural)
  'createIndex', 'createIndices',
  'dropIndex', 'dropIndices',
  // Unique constraint (singular + plural)
  'createUniqueConstraint', 'createUniqueConstraints',
  'dropUniqueConstraint', 'dropUniqueConstraints',
  // Foreign key (singular + plural)
  'createForeignKey', 'createForeignKeys',
  'dropForeignKey', 'dropForeignKeys',
  // Primary key
  'createPrimaryKey', 'dropPrimaryKey', 'updatePrimaryKeys',
  // Check constraint (singular + plural)
  'createCheckConstraint', 'createCheckConstraints',
  'dropCheckConstraint', 'dropCheckConstraints',
  // Exclusion constraint (singular + plural)
  'createExclusionConstraint', 'createExclusionConstraints',
  'dropExclusionConstraint', 'dropExclusionConstraints',
  // View operations
  'createView', 'dropView',
  // Schema/database operations
  'createSchema', 'dropSchema',
]);

export async function extractTypeORMSQL(filePath: string): Promise<ExtractionResult> {
  const source = await readTextMigrationFile(filePath);
  return extractTypeORMSQLFromSource(source, filePath);
}

export async function extractTypeORMSQLFromSource(
  source: string,
  filePath = '<memory>',
): Promise<ExtractionResult> {
  const warnings: ExtractionWarning[] = [];
  const queries: string[] = [];
  const sourceRanges: Array<{ startOffset: number; endOffset: number }> = [];

  // Dynamic import to keep typescript-estree as devDependency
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
    // Surface this single file as unanalyzable and let analysis continue.
    const message = err instanceof Error ? err.message : String(err);
    warnings.push({
      filePath,
      line: 1,
      column: 0,
      message: `Could not parse TypeORM migration source: ${message}; this file could not be analyzed`,
      unanalyzable: true,
    });
    return { sql: '', warnings };
  }

  unwrapTypeCasts(ast);
  const staticStrings = new StaticStrings(ast);

  // Find the up() method in the class
  const upInfo = findUpMethod(ast);
  if (!upInfo) {
    warnings.push({
      filePath,
      line: 1,
      column: 0,
      message: 'No up() method found in TypeORM migration',
      unanalyzable: true,
    });
    return { sql: '', warnings };
  }

  // Walk the up() method body to find <paramName>.query() calls
  // Gap 11: track conditional depth to warn about conditional SQL
  const conditionalTypes = new Set(['IfStatement', 'ConditionalExpression', 'SwitchCase']);
  const queryRunnerNames = new Set([upInfo.paramName]);
  const managerNames = new Set<string>();
  const queryFunctionNames = new Set<string>();
  let conditionalDepth = 0;
  // Whether a query call was RECOGNIZED, not whether one was successfully extracted.
  // A dynamic queryRunner.query(`...${x}`) or a builder call already warned on its own
  // line; claiming below that no call exists would contradict that warning and inflate
  // the unanalyzable count the coverage line is computed from.
  let foundQuery = false;

  walkNodeWithContext(upInfo.body, {
    enter(node: TSNode) {
      if (conditionalTypes.has(node.type)) conditionalDepth++;

      if (node.type === 'VariableDeclarator') {
        trackTypeORMAlias(node, queryRunnerNames, managerNames, queryFunctionNames);
      }

      if (node.type === 'CallExpression') {
        // Check for builder API calls (queryRunner.createTable(), etc.)
        const callee = node.callee as TSNode;
        if (
          callee?.type === 'MemberExpression' &&
          (callee.object as TSNode)?.type === 'Identifier' &&
          queryRunnerNames.has((callee.object as TSNode).name as string) &&
          (callee.property as TSNode)?.type === 'Identifier' &&
          TYPEORM_BUILDER_METHODS.has((callee.property as TSNode).name as string)
        ) {
          foundQuery = true;
          const methodName = (callee.property as TSNode).name as string;
          const loc = node.loc?.start ?? { line: 0, column: 0 };
          warnings.push({
            filePath,
            line: loc.line,
            column: loc.column,
            message: `TypeORM builder API detected (${upInfo.paramName}.${methodName}) -- pgfence can only analyze ${upInfo.paramName}.query() raw SQL calls`,
            unanalyzable: true,
          });
          return;
        }

        // EntityManager data APIs (queryRunner.manager.delete(), manager.createQueryBuilder(), ...)
        // run SQL pgfence cannot see. Surface them instead of silently skipping.
        const managerMethod = getManagerDataMethod(node, queryRunnerNames, managerNames);
        if (managerMethod !== null) {
          foundQuery = true;
          const loc = node.loc?.start ?? { line: 0, column: 0 };
          warnings.push({
            filePath,
            line: loc.line,
            column: loc.column,
            message: `TypeORM EntityManager API detected (manager.${managerMethod}) -- pgfence can only analyze ${upInfo.paramName}.query() raw SQL calls`,
            unanalyzable: true,
          });
          return;
        }

        // Check for queryRunner.query() calls
        if (isQueryRunnerQuery(node, queryRunnerNames, managerNames) || isQueryFunctionCall(node, queryFunctionNames)) {
          foundQuery = true;
          const args = node.arguments as TSNode[];
          if (args.length === 0) return;

          const arg = args[0];
          const extracted = staticStrings.text(arg);
          if (extracted !== null) {
            queries.push(extracted.value);
            sourceRanges.push(extracted.range);
            if (conditionalDepth > 0) {
              const loc = node.loc?.start ?? { line: 0, column: 0 };
              warnings.push({
                filePath,
                line: loc.line,
                column: loc.column,
                message: `Conditional SQL at line ${loc.line} -- statement may or may not execute depending on runtime condition`,
                unanalyzable: true,
              });
            }
          } else {
            const loc = arg.loc?.start ?? { line: 0, column: 0 };
            warnings.push({
              filePath,
              line: loc.line,
              column: loc.column,
              message: 'Dynamic SQL -- cannot statically analyze queryRunner.query() argument',
              unanalyzable: true,
            });
          }
        }
      }
    },
    leave(node: TSNode) {
      if (conditionalTypes.has(node.type)) conditionalDepth--;
    },
  });

  for (const use of findUninspectedUses(
    upInfo.body,
    new Set([...queryRunnerNames, ...managerNames, ...queryFunctionNames]),
    (member, access, parent) => isInspectedMember(member, access, parent, managerNames),
  )) {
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
  // whose only query() call is dynamic, or which uses the builder API, already carries a
  // warning naming that line, and a second warning saying no call was found would be
  // factually false and would double count that one statement in the coverage denominator.
  if (!foundQuery) {
    warnings.push({
      filePath,
      line: 1,
      column: 0,
      message: 'No queryRunner.query() calls found in TypeORM migration up(); any SQL it runs was not analyzed',
      unanalyzable: true,
    });
  }

  return { sql: joinSqlPieces(queries), warnings, autoCommit: upInfo.autoCommit, sourceRanges, sourceText: source, statements: queries };
}

function findUpMethod(ast: TSNode): UpMethodInfo | null {
  let body: TSNode | null = null;
  let paramName = 'queryRunner';
  let autoCommit = false;
  let classBody: TSNode | null = null;

  walkNode(ast, (node: TSNode) => {
    if (body) return;
    if (node.type !== 'ClassBody') return;

    const members = node.body as TSNode[] | undefined;
    for (const member of members ?? []) {
      if (
        member.type !== 'MethodDefinition' ||
        (member.key as TSNode)?.type !== 'Identifier' ||
        ((member.key as TSNode).name as string) !== 'up'
      ) {
        continue;
      }

      const method = member.value as TSNode;
      body = method;
      classBody = node;

      // Extract the first parameter name (e.g. `qr` from `up(qr: QueryRunner)`)
      const params = method.params as TSNode[] | undefined;
      if (params && params.length > 0) {
        const firstParam = params[0];
        if (firstParam.type === 'Identifier') {
          paramName = firstParam.name as string;
        }
      }
      break;
    }
  });

  if (!body) return null;

  // Check for `transaction = false` class property
  if (classBody) {
    const members = (classBody as TSNode).body as TSNode[] | undefined;
    if (members) {
      for (const member of members) {
        if (
          member.type === 'PropertyDefinition' &&
          (member.key as TSNode)?.type === 'Identifier' &&
          ((member.key as TSNode).name as string) === 'transaction' &&
          (member.value as TSNode)?.type === 'Literal' &&
          (member.value as TSNode).value === false
        ) {
          autoCommit = true;
          break;
        }
      }
    }
  }

  return { body, paramName, autoCommit };
}

function isQueryRunnerQuery(node: TSNode, queryRunnerNames: Set<string>, managerNames: Set<string>): boolean {
  const callee = node.callee as TSNode;
  if (callee?.type !== 'MemberExpression') return false;
  const prop = callee.property as TSNode;
  if (prop?.type !== 'Identifier' || (prop.name as string) !== 'query') return false;
  const obj = callee.object as TSNode;
  // queryRunner.query()
  if (obj?.type === 'Identifier' && queryRunnerNames.has(obj.name as string)) return true;
  // manager.query(), where manager aliases queryRunner.manager
  if (obj?.type === 'Identifier' && managerNames.has(obj.name as string)) return true;
  // queryRunner.manager.query()
  if (obj?.type === 'MemberExpression') {
    const innerObj = obj.object as TSNode;
    const innerProp = obj.property as TSNode;
    if (innerObj?.type === 'Identifier' && queryRunnerNames.has(innerObj.name as string) &&
        innerProp?.type === 'Identifier' && (innerProp.name as string) === 'manager') {
      return true;
    }
  }
  return false;
}

// EntityManager methods that issue SQL (writes, or hand back a builder/repository
// whose later calls issue SQL). Read-only finders are deliberately not listed.
const TYPEORM_MANAGER_DATA_METHODS = new Set([
  'insert', 'update', 'upsert', 'delete', 'softDelete', 'restore',
  'save', 'remove', 'softRemove', 'recover', 'increment', 'decrement', 'clear',
  'createQueryBuilder', 'getRepository', 'getTreeRepository', 'withRepository',
  'getCustomRepository',
]);

function getManagerDataMethod(node: TSNode, queryRunnerNames: Set<string>, managerNames: Set<string>): string | null {
  const callee = node.callee as TSNode;
  if (callee?.type !== 'MemberExpression') return null;
  const prop = callee.property as TSNode;
  if (prop?.type !== 'Identifier') return null;
  const method = prop.name as string;
  if (!TYPEORM_MANAGER_DATA_METHODS.has(method)) return null;
  const obj = callee.object as TSNode;
  // manager.delete(), where manager aliases queryRunner.manager
  if (obj?.type === 'Identifier' && managerNames.has(obj.name as string)) return method;
  // queryRunner.manager.delete()
  if (obj?.type === 'MemberExpression') {
    const innerObj = obj.object as TSNode;
    const innerProp = obj.property as TSNode;
    if (innerObj?.type === 'Identifier' && queryRunnerNames.has(innerObj.name as string) &&
        innerProp?.type === 'Identifier' && (innerProp.name as string) === 'manager') {
      return method;
    }
  }
  return null;
}

// QueryRunner members that cannot change the schema or data: catalog reads and transaction control.
const TYPEORM_HARMLESS_RUNNER_MEMBERS = new Set([
  'hasTable', 'hasColumn', 'hasSchema', 'hasDatabase', 'getTable', 'getTables', 'getView', 'getViews',
  'getSchemas', 'getDatabases', 'getCurrentSchema', 'getCurrentDatabase', 'getVersion',
  'connect', 'release', 'isReleased', 'isTransactionActive',
  'startTransaction', 'commitTransaction', 'rollbackTransaction', 'getReplicationMode', 'data',
]);

const TYPEORM_HARMLESS_MANAGER_MEMBERS = new Set([
  'find', 'findBy', 'findAndCount', 'findAndCountBy', 'findOne', 'findOneBy', 'findOneOrFail', 'findOneByOrFail',
  'count', 'countBy', 'exists', 'existsBy', 'sum', 'average', 'minimum', 'maximum',
  'create', 'merge', 'preload', 'hasId', 'getId',
]);

function isInspectedMember(
  member: string,
  access: TSNode,
  parent: TSNode | undefined,
  managerNames: ReadonlySet<string>,
): MemberInspection {
  const ownerName = (access.object as TSNode | undefined)?.name as string;
  if (managerNames.has(ownerName)) {
    if (TYPEORM_HARMLESS_MANAGER_MEMBERS.has(member) || isConnectionSetting(member, access, parent)) return 'always';
    return member === 'query' || TYPEORM_MANAGER_DATA_METHODS.has(member) ? 'called' : 'never';
  }
  if (member === '()') return 'called';
  if (member === 'manager') {
    // queryRunner.manager on its own (passed on, returned) is as opaque as the runner itself.
    if (parent?.type === 'VariableDeclarator') return 'called';
    if (parent?.type !== 'MemberExpression' || parent.object !== access) return 'never';
    const method = parent.property as TSNode;
    const name = method.type === 'Identifier' ? (method.name as string) : '';
    return name === 'query' || TYPEORM_MANAGER_DATA_METHODS.has(name) || TYPEORM_HARMLESS_MANAGER_MEMBERS.has(name) ? 'called' : 'never';
  }
  if (TYPEORM_HARMLESS_RUNNER_MEMBERS.has(member) || isConnectionSetting(member, access, parent)) return 'always';
  return member === 'query' || TYPEORM_BUILDER_METHODS.has(member) ? 'called' : 'never';
}

/** `connection.options` and the like describe the connection; `connection.query()` runs SQL. */
function isConnectionSetting(member: string, access: TSNode, parent: TSNode | undefined): boolean {
  return (member === 'connection' || member === 'dataSource') &&
    parent?.type === 'MemberExpression' && parent.object === access &&
    ['options', 'driver', 'name', 'isInitialized', 'getMetadata', 'entityMetadatas'].includes((parent.property as TSNode).name as string);
}

function isQueryFunctionCall(node: TSNode, queryFunctionNames: Set<string>): boolean {
  const callee = node.callee as TSNode;
  return callee?.type === 'Identifier' && queryFunctionNames.has(callee.name as string);
}

function trackTypeORMAlias(
  node: TSNode,
  queryRunnerNames: Set<string>,
  managerNames: Set<string>,
  queryFunctionNames: Set<string>,
): void {
  const id = node.id as TSNode | undefined;
  const init = node.init as TSNode | undefined;
  if (!id || !init) return;

  if (id.type === 'Identifier' && init.type === 'Identifier' && queryRunnerNames.has(init.name as string)) {
    queryRunnerNames.add(id.name as string);
    return;
  }

  if (id.type === 'Identifier' && isManagerMember(init, queryRunnerNames)) {
    managerNames.add(id.name as string);
    return;
  }

  if (id.type === 'Identifier' && isQueryMember(init, queryRunnerNames, managerNames)) {
    queryFunctionNames.add(id.name as string);
    return;
  }

  if (id.type === 'ObjectPattern' && init.type === 'Identifier' && queryRunnerNames.has(init.name as string)) {
    const properties = id.properties as TSNode[] | undefined;
    for (const prop of properties ?? []) {
      if (prop.type !== 'Property') continue;
      const key = prop.key as TSNode;
      const value = prop.value as TSNode;
      if (key?.type === 'Identifier' && key.name === 'query' && value?.type === 'Identifier') {
        queryFunctionNames.add(value.name as string);
      }
      if (key?.type === 'Identifier' && key.name === 'manager' && value?.type === 'Identifier') {
        managerNames.add(value.name as string);
      }
    }
  }

  if (id.type === 'ObjectPattern' && isManagerMember(init, queryRunnerNames)) {
    const properties = id.properties as TSNode[] | undefined;
    for (const prop of properties ?? []) {
      if (prop.type !== 'Property') continue;
      const key = prop.key as TSNode;
      const value = prop.value as TSNode;
      if (key?.type === 'Identifier' && key.name === 'query' && value?.type === 'Identifier') {
        queryFunctionNames.add(value.name as string);
      }
    }
  }
}

function isQueryMember(node: TSNode, queryRunnerNames: Set<string>, managerNames: Set<string>): boolean {
  if (node.type !== 'MemberExpression') return false;
  const prop = node.property as TSNode;
  if (prop?.type !== 'Identifier' || prop.name !== 'query') return false;
  const obj = node.object as TSNode;
  if (obj?.type === 'Identifier' && queryRunnerNames.has(obj.name as string)) return true;
  if (obj?.type === 'Identifier' && managerNames.has(obj.name as string)) return true;
  return isManagerMember(obj, queryRunnerNames);
}

function isManagerMember(node: TSNode, queryRunnerNames: Set<string>): boolean {
  if (node.type !== 'MemberExpression') return false;
  const prop = node.property as TSNode;
  if (prop?.type !== 'Identifier' || prop.name !== 'manager') return false;
  const obj = node.object as TSNode;
  return obj?.type === 'Identifier' && queryRunnerNames.has(obj.name as string);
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
