/**
 * Sequelize Schema Builder Transpiler: Gap 13
 *
 * Converts Sequelize queryInterface method calls (createTable, addColumn, etc.)
 * into SQL strings that can flow through the normal parse→analyze pipeline.
 */

import type { ExtractionWarning } from '../types.js';

const FK_ACTIONS = new Set(['CASCADE', 'RESTRICT', 'NO ACTION', 'SET NULL', 'SET DEFAULT']);

interface TSNode {
  type: string;
  loc?: { start: { line: number; column: number }; end: { line: number; column: number } };
  [key: string]: unknown;
}

const SEQUELIZE_TYPE_MAP: Record<string, string> = {
  STRING: 'varchar(255)',
  TEXT: 'text',
  CITEXT: 'citext',
  INTEGER: 'integer',
  BIGINT: 'bigint',
  SMALLINT: 'smallint',
  FLOAT: 'real',
  REAL: 'real',
  DOUBLE: 'double precision',
  DECIMAL: 'numeric',
  BOOLEAN: 'boolean',
  DATE: 'timestamp with time zone',
  DATEONLY: 'date',
  TIME: 'time',
  UUID: 'uuid',
  UUIDV4: 'uuid',
  UUIDV1: 'uuid',
  JSON: 'json',
  JSONB: 'jsonb',
  BLOB: 'bytea',
  ENUM: 'text',
  HSTORE: 'hstore',
  INET: 'inet',
  CIDR: 'cidr',
  MACADDR: 'macaddr',
};

export interface TranspileResult {
  sql: string[];
  warnings: ExtractionWarning[];
}

/**
 * Transpile a queryInterface method call into SQL.
 */
export function transpileSequelizeCall(
  callNode: TSNode,
  filePath: string,
): TranspileResult {
  const sql: string[] = [];
  const warnings: ExtractionWarning[] = [];

  const callee = callNode.callee as TSNode;
  if (callee?.type !== 'MemberExpression') return { sql, warnings };

  const prop = callee.property as TSNode;
  if (prop?.type !== 'Identifier') return { sql, warnings };

  const methodName = prop.name as string;
  const args = callNode.arguments as TSNode[];

  switch (methodName) {
    case 'createTable':
      return transpileCreateTable(args, filePath);
    case 'addColumn':
      return transpileAddColumn(args, filePath);
    case 'removeColumn':
      return transpileRemoveColumn(args, filePath);
    case 'renameColumn':
      return transpileRenameColumn(args, filePath);
    case 'changeColumn':
      return transpileChangeColumn(args, filePath);
    case 'addIndex':
      return transpileAddIndex(args, filePath);
    case 'removeIndex':
      return transpileRemoveIndex(args, filePath);
    case 'dropTable':
      return transpileDropTable(args, filePath);
    case 'renameTable':
      return transpileRenameTable(args, filePath);
    case 'addConstraint':
      return transpileAddConstraint(args, filePath);
    case 'removeConstraint':
      return transpileRemoveConstraint(args, filePath);
    default:
      warnings.push({
        filePath,
        line: callNode.loc?.start?.line ?? 0,
        column: callNode.loc?.start?.column ?? 0,
        message: `Unsupported Sequelize queryInterface method: ${methodName}`,
        unanalyzable: true,
      });
      return { sql, warnings };
  }
}

function getStringArg(node: TSNode): string | null {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') {
    const quasis = node.quasis as TSNode[];
    const expressions = node.expressions as TSNode[];
    if (expressions.length === 0) {
      return quasis.map((q) => (q.value as { cooked: string }).cooked).join('');
    }
  }
  return null;
}

function resolveSequelizeType(typeNode: TSNode): string | null {
  // DataTypes.STRING, Sequelize.STRING
  if (typeNode.type === 'MemberExpression') {
    const prop = typeNode.property as TSNode;
    if (prop?.type === 'Identifier') {
      return SEQUELIZE_TYPE_MAP[prop.name as string] ?? null;
    }
  }
  // DataTypes.STRING(100) - CallExpression wrapping MemberExpression
  if (typeNode.type === 'CallExpression') {
    const callee = typeNode.callee as TSNode;
    if (callee?.type === 'MemberExpression') {
      const prop = callee.property as TSNode;
      if (prop?.type === 'Identifier') {
        const baseName = prop.name as string;
        const args = typeNode.arguments as TSNode[];
        // DataTypes.ARRAY(DataTypes.UUID) is uuid[]. The element type is part of
        // the column type, so an unresolvable element type means the whole type
        // is unresolved (never silently degraded to text[]).
        if (baseName === 'ARRAY') {
          if (args.length === 0) return null;
          const element = resolveSequelizeType(args[0]);
          return element ? `${element}[]` : null;
        }
        const baseType = SEQUELIZE_TYPE_MAP[baseName];
        if (!baseType) return null;

        if (baseName === 'STRING' && args.length > 0) {
          const len = args[0];
          if (len.type === 'Literal' && typeof len.value === 'number') {
            return `varchar(${len.value})`;
          }
        }
        if (baseName === 'DECIMAL' && args.length >= 2) {
          const p = args[0];
          const s = args[1];
          if (p.type === 'Literal' && typeof p.value === 'number' &&
              s.type === 'Literal' && typeof s.value === 'number') {
            return `numeric(${p.value},${s.value})`;
          }
        }
        return baseType;
      }
    }
  }
  return null;
}

function transpileCreateTable(args: TSNode[], filePath: string): TranspileResult {
  const sql: string[] = [];
  const warnings: ExtractionWarning[] = [];

  if (args.length < 2) {
    warnings.push({
      filePath,
      line: args[0]?.loc?.start?.line ?? 0,
      column: args[0]?.loc?.start?.column ?? 0,
      message: `createTable() called with ${args.length} arguments (expected 2): cannot transpile, manual review required`,
      unanalyzable: true,
    });
    return { sql, warnings };
  }

  const tableName = getStringArg(args[0]);
  if (!tableName) {
    warnings.push({
      filePath,
      line: args[0].loc?.start?.line ?? 0,
      column: args[0].loc?.start?.column ?? 0,
      message: 'Dynamic table name in createTable: cannot transpile',
      unanalyzable: true,
    });
    return { sql, warnings };
  }

  const colsObj = args[1];
  if (colsObj.type !== 'ObjectExpression') {
    warnings.push({
      filePath,
      line: colsObj.loc?.start?.line ?? 0,
      column: colsObj.loc?.start?.column ?? 0,
      message: 'Non-object columns argument in createTable: cannot transpile',
      unanalyzable: true,
    });
    return { sql, warnings };
  }

  const columns: string[] = [];
  const properties = colsObj.properties as TSNode[];
  for (const prop of properties) {
    if (prop.type !== 'Property') continue;
    if ((prop as { computed?: boolean }).computed === true) {
      warnings.push({
        filePath,
        line: prop.loc?.start?.line ?? 0,
        column: prop.loc?.start?.column ?? 0,
        message: 'Computed Sequelize createTable column key: cannot statically resolve column name',
        unanalyzable: true,
      });
      continue;
    }
    const key = prop.key as TSNode;
    const colName = key.type === 'Identifier' ? (key.name as string) : getStringArg(key);
    if (!colName) continue;

    const value = prop.value as TSNode;
    const colDef = parseSequelizeColumnDef(value, filePath, warnings);
    if (colDef) {
      columns.push(`"${colName}" ${colDef}`);
    }
  }

  if (warnings.some((warning) => warning.unanalyzable)) {
    return { sql, warnings };
  }

  if (columns.length > 0) {
    sql.push(`CREATE TABLE "${tableName}" (${columns.join(', ')})`);
  }

  return { sql, warnings };
}

const SERIAL_TYPES: Readonly<Record<string, string>> = {
  smallint: 'smallserial', integer: 'serial', bigint: 'bigserial',
};

/** `{ ...base, allowNull: false }`: what `base` holds is not visible here. */
function pushUnreadAttributes(warnings: ExtractionWarning[], filePath: string, node: TSNode): void {
  warnings.push({
    filePath,
    line: node.loc?.start?.line ?? 0,
    column: node.loc?.start?.column ?? 0,
    message: 'Sequelize column definition uses a spread: the attributes it adds were not analyzed, manual review required',
    unanalyzable: true,
  });
}

function parseSequelizeColumnDef(
  node: TSNode,
  filePath: string,
  warnings: ExtractionWarning[],
  warnOnUnresolvedDefault = false,
): string | null {
  // Simple type: DataTypes.STRING
  const simpleType = resolveSequelizeType(node);
  if (simpleType) return simpleType;

  // Object definition: { type: DataTypes.STRING, allowNull: false, ... }
  if (node.type === 'ObjectExpression') {
    const props = node.properties as TSNode[];
    let type = '';
    let modifiers = '';
    let unresolvedForeignKey = false;
    let defaultNode: TSNode | null = null;
    let isAutoIncrement = false;

    for (const prop of props) {
      if (prop.type !== 'Property') {
        pushUnreadAttributes(warnings, filePath, prop);
        continue;
      }
      const key = prop.key as TSNode;
      const keyName = key.type === 'Identifier' ? (key.name as string) : null;
      const value = prop.value as TSNode;

      switch (keyName) {
        case 'type': {
          const resolved = resolveSequelizeType(value);
          if (resolved) type = resolved;
          break;
        }
        case 'allowNull':
          if (value.type === 'Literal' && value.value === false) {
            modifiers += ' NOT NULL';
          }
          break;
        case 'defaultValue':
          // Rendered after the loop: the column type (json vs array) decides how
          // arrays and objects are written, and `type` may come after this key.
          defaultNode = value;
          break;
        case 'primaryKey':
          if (value.type === 'Literal' && value.value === true) {
            modifiers += ' PRIMARY KEY';
          }
          break;
        case 'unique':
          if (value.type === 'Literal' && value.value === true) {
            modifiers += ' UNIQUE';
          }
          break;
        case 'autoIncrement':
          isAutoIncrement = value.type === 'Literal' && value.value === true;
          break;
        case 'references':
          if (value.type === 'ObjectExpression') {
            let refTable = '';
            let refCol = '';
            let sawTable = false;
            let sawKey = false;
            for (const refProp of value.properties as TSNode[]) {
              if (refProp.type !== 'Property') continue;
              const rk = refProp.key as TSNode;
              const rv = refProp.value as TSNode;
              if (rk.type === 'Identifier' && (rk.name as string) === 'model') {
                sawTable = true;
                const resolved = getStringArg(rv);
                if (resolved) refTable = resolved;
                else unresolvedForeignKey = true;
              }
              if (rk.type === 'Identifier' && (rk.name as string) === 'key') {
                sawKey = true;
                const resolved = getStringArg(rv);
                if (resolved) refCol = resolved;
                else unresolvedForeignKey = true;
              }
            }
            if (refTable && refCol) {
              modifiers += ` REFERENCES "${refTable}"("${refCol}")`;
            } else {
              unresolvedForeignKey = true;
            }
            if (!sawTable || !sawKey) unresolvedForeignKey = true;
          } else {
            unresolvedForeignKey = true;
          }
          break;
        case 'onDelete': {
          const action = getStringArg(value);
          if (action && FK_ACTIONS.has(action.toUpperCase())) modifiers += ` ON DELETE ${action.toUpperCase()}`;
          break;
        }
        case 'onUpdate': {
          const action = getStringArg(value);
          if (action && FK_ACTIONS.has(action.toUpperCase())) modifiers += ` ON UPDATE ${action.toUpperCase()}`;
          break;
        }
      }
    }

    // On an existing table this is a serial column: a sequence default, and a rewrite of every row.
    if (isAutoIncrement && warnOnUnresolvedDefault) {
      type = SERIAL_TYPES[type.toLowerCase()] ?? type;
    }

    if (defaultNode) {
      const rendered = sequelizeDefaultToSql(defaultNode, type);
      if (rendered === null) {
        if (warnOnUnresolvedDefault) {
          // The default decides whether ADD COLUMN is a metadata-only change or a
          // table rewrite, so an unresolved one must not be dropped silently.
          // Assume the worst (a non-constant default) and say so.
          modifiers += ' DEFAULT pgfence_volatile_expr()';
          warnings.push({
            filePath,
            line: defaultNode.loc?.start?.line ?? 0,
            column: defaultNode.loc?.start?.column ?? 0,
            message: 'Sequelize column defaultValue could not be statically resolved: assuming a non-constant DEFAULT, manual review required',
            unanalyzable: true,
          });
        }
      } else if (rendered !== CLIENT_SIDE_DEFAULT) {
        modifiers += ` DEFAULT ${rendered}`;
      }
    }

    if (type && !unresolvedForeignKey) return type + modifiers;

    if (unresolvedForeignKey) {
      warnings.push({
        filePath,
        line: node.loc?.start?.line ?? 0,
        column: node.loc?.start?.column ?? 0,
        message: 'Sequelize column REFERENCES metadata could not be fully resolved: cannot transpile safely',
        unanalyzable: true,
      });
      return null;
    }

    warnings.push({
      filePath,
      line: node.loc?.start?.line ?? 0,
      column: node.loc?.start?.column ?? 0,
      message: 'Could not resolve Sequelize column type: cannot transpile',
      unanalyzable: true,
    });
    return null;
  }

  // A bare type that did not resolve (unknown DataTypes member, or an ARRAY whose
  // element type could not be resolved) must not vanish silently.
  warnings.push({
    filePath,
    line: node.loc?.start?.line ?? 0,
    column: node.loc?.start?.column ?? 0,
    message: 'Could not resolve Sequelize column type: cannot transpile',
    unanalyzable: true,
  });
  return null;
}

function transpileAddColumn(args: TSNode[], filePath: string): TranspileResult {
  const sql: string[] = [];
  const warnings: ExtractionWarning[] = [];

  if (args.length < 3) {
    warnings.push({
      filePath,
      line: args[0]?.loc?.start?.line ?? 0,
      column: args[0]?.loc?.start?.column ?? 0,
      message: `addColumn() called with ${args.length} arguments (expected 3): cannot transpile, manual review required`,
      unanalyzable: true,
    });
    return { sql, warnings };
  }
  const tableName = getStringArg(args[0]);
  const colName = getStringArg(args[1]);
  if (!tableName || !colName) {
    warnings.push({
      filePath,
      line: args[0].loc?.start?.line ?? 0,
      column: args[0].loc?.start?.column ?? 0,
      message: 'Dynamic table/column name in addColumn: cannot statically analyze',
      unanalyzable: true,
    });
    return { sql, warnings };
  }

  const colDef = parseSequelizeColumnDef(args[2], filePath, warnings, true);
  if (colDef) {
    sql.push(`ALTER TABLE "${tableName}" ADD COLUMN "${colName}" ${colDef}`);
  } else if (warnings.some((warning) => warning.unanalyzable)) {
    return { sql, warnings };
  }

  return { sql, warnings };
}

function transpileRemoveColumn(args: TSNode[], filePath: string): TranspileResult {
  const sql: string[] = [];
  const warnings: ExtractionWarning[] = [];
  if (args.length < 2) {
    warnings.push({
      filePath,
      line: args[0]?.loc?.start?.line ?? 0,
      column: args[0]?.loc?.start?.column ?? 0,
      message: `removeColumn() called with ${args.length} arguments (expected 2): cannot transpile, manual review required`,
      unanalyzable: true,
    });
    return { sql, warnings };
  }
  const tableName = getStringArg(args[0]);
  const colName = getStringArg(args[1]);
  if (tableName && colName) {
    sql.push(`ALTER TABLE "${tableName}" DROP COLUMN "${colName}"`);
  } else {
    warnings.push({
      filePath,
      line: args[0].loc?.start?.line ?? 0,
      column: args[0].loc?.start?.column ?? 0,
      message: 'Dynamic table/column name in removeColumn, cannot statically analyze',
      unanalyzable: true,
    });
  }
  return { sql, warnings };
}

function transpileRenameColumn(args: TSNode[], filePath: string): TranspileResult {
  const sql: string[] = [];
  const warnings: ExtractionWarning[] = [];
  if (args.length < 3) {
    warnings.push({
      filePath,
      line: args[0]?.loc?.start?.line ?? 0,
      column: args[0]?.loc?.start?.column ?? 0,
      message: `renameColumn() called with ${args.length} arguments (expected 3): cannot transpile, manual review required`,
      unanalyzable: true,
    });
    return { sql, warnings };
  }
  const tableName = getStringArg(args[0]);
  const from = getStringArg(args[1]);
  const to = getStringArg(args[2]);
  if (tableName && from && to) {
    sql.push(`ALTER TABLE "${tableName}" RENAME COLUMN "${from}" TO "${to}"`);
  } else {
    warnings.push({
      filePath,
      line: args[0].loc?.start?.line ?? 0,
      column: args[0].loc?.start?.column ?? 0,
      message: 'Dynamic table/column name in renameColumn, cannot statically analyze',
      unanalyzable: true,
    });
  }
  return { sql, warnings };
}

/** Marker: the default is generated client-side by Sequelize and never reaches SQL. */
const CLIENT_SIDE_DEFAULT = Symbol('client-side-default');

function quoteSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Statically evaluate a JS literal-ish AST node (literals, arrays, plain
 * objects, template literals without expressions). Returns undefined when any
 * part is not statically known.
 */
function staticValue(node: TSNode): unknown {
  switch (node.type) {
    case 'Literal':
      if (typeof node.value === 'string' || typeof node.value === 'number' || typeof node.value === 'boolean' || node.value === null) {
        return node.value;
      }
      return undefined;
    case 'TemplateLiteral': {
      const text = getStringArg(node);
      return text === null ? undefined : text;
    }
    case 'UnaryExpression': {
      const arg = node.argument as TSNode;
      if ((node.operator === '-' || node.operator === '+') && arg.type === 'Literal' && typeof arg.value === 'number') {
        return node.operator === '-' ? -arg.value : arg.value;
      }
      return undefined;
    }
    case 'ArrayExpression': {
      const out: unknown[] = [];
      for (const element of node.elements as Array<TSNode | null>) {
        if (!element) return undefined;
        const value = staticValue(element);
        if (value === undefined) return undefined;
        out.push(value);
      }
      return out;
    }
    case 'ObjectExpression': {
      const out: Record<string, unknown> = {};
      for (const prop of node.properties as TSNode[]) {
        if (prop.type !== 'Property' || (prop as { computed?: boolean }).computed === true) return undefined;
        const key = prop.key as TSNode;
        const name = key.type === 'Identifier' ? (key.name as string) : getStringArg(key);
        if (!name) return undefined;
        const value = staticValue(prop.value as TSNode);
        if (value === undefined) return undefined;
        out[name] = value;
      }
      return out;
    }
    default:
      return undefined;
  }
}

function scalarToSql(value: unknown): string | null {
  if (typeof value === 'string') return quoteSqlString(value);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  if (value === null) return 'NULL';
  return null;
}

/**
 * Render a Sequelize column `defaultValue` AST node to a SQL default expression.
 * Returns CLIENT_SIDE_DEFAULT when Sequelize generates the value in JS (UUIDV1/
 * UUIDV4) so no DEFAULT reaches the database, or null when the node is not
 * statically resolvable. A Sequelize.literal() is treated as a volatile
 * expression placeholder so the analyzer still flags it.
 *
 * `sqlType` is the already-resolved column type: arrays and plain objects are
 * emitted as JSON text for json/jsonb columns and as Postgres array values
 * otherwise (`[]` becomes the empty array literal '{}').
 */
function sequelizeDefaultToSql(value: TSNode, sqlType = ''): string | typeof CLIENT_SIDE_DEFAULT | null {
  if (value.type === 'ArrayExpression' || value.type === 'ObjectExpression') {
    const evaluated = staticValue(value);
    if (evaluated === undefined) return null;
    if (/^jsonb?$/i.test(sqlType)) return quoteSqlString(JSON.stringify(evaluated));
    if (Array.isArray(evaluated)) {
      if (evaluated.length === 0) return `'{}'`;
      const elements = evaluated.map((element) => scalarToSql(element));
      return elements.every((element): element is string => element !== null) ? `ARRAY[${elements.join(', ')}]` : null;
    }
    // A plain object default on a non-JSON column is not something Sequelize can render.
    return null;
  }

  const scalar = scalarToSql(staticValue(value));
  if (scalar !== null) return scalar;

  if (value.type === 'MemberExpression') {
    const prop = value.property as TSNode;
    const name = prop?.type === 'Identifier' ? (prop.name as string) : null;
    if (name === 'NOW') return 'now()';
    if (name === 'UUIDV1' || name === 'UUIDV4') return CLIENT_SIDE_DEFAULT;
    return null;
  }

  if (value.type === 'CallExpression') {
    const defCallee = value.callee as TSNode;
    const calleeProp = defCallee?.type === 'MemberExpression' ? (defCallee.property as TSNode) : null;
    const calleeName = calleeProp?.type === 'Identifier' ? (calleeProp.name as string) : null;
    if (calleeName === 'literal') return 'pgfence_volatile_expr()';
    if (calleeName === 'fn') {
      // Sequelize.fn('now'), Sequelize.fn('lower', 'ABC')
      const callArgs = value.arguments as TSNode[];
      const fnName = callArgs[0] ? getStringArg(callArgs[0]) : null;
      if (!fnName || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(fnName)) return null;
      const rendered: string[] = [];
      for (const arg of callArgs.slice(1)) {
        const sqlArg = scalarToSql(staticValue(arg));
        if (sqlArg === null) return null;
        rendered.push(sqlArg);
      }
      return `${fnName}(${rendered.join(', ')})`;
    }
  }
  return null;
}

function transpileChangeColumn(args: TSNode[], filePath: string): TranspileResult {
  const sql: string[] = [];
  const warnings: ExtractionWarning[] = [];

  if (args.length < 3) {
    warnings.push({
      filePath,
      line: args[0]?.loc?.start?.line ?? 0,
      column: args[0]?.loc?.start?.column ?? 0,
      message: `changeColumn() called with ${args.length} arguments (expected 3): cannot transpile, manual review required`,
      unanalyzable: true,
    });
    return { sql, warnings };
  }
  const tableName = getStringArg(args[0]);
  const colName = getStringArg(args[1]);
  if (!tableName || !colName) {
    warnings.push({
      filePath,
      line: args[0].loc?.start?.line ?? 0,
      column: args[0].loc?.start?.column ?? 0,
      message: 'Dynamic table/column name in changeColumn: cannot statically analyze',
      unanalyzable: true,
    });
    return { sql, warnings };
  }

  const typeDef = args[2];
  const resolvedType = resolveSequelizeType(typeDef);
  if (resolvedType) {
    sql.push(`ALTER TABLE "${tableName}" ALTER COLUMN "${colName}" TYPE ${resolvedType}`);
  } else if (typeDef.type === 'ObjectExpression') {
    // Object form: { type, allowNull, defaultValue, ... }. Sequelize's
    // changeColumn applies each attribute, so emit a separate ALTER COLUMN
    // statement per attribute. Reading only `type` (the previous behavior)
    // silently dropped SET NOT NULL / SET DEFAULT and, because Sequelize
    // normalization always carries a `type`, fabricated a phantom TYPE rewrite
    // for changes that were really just a nullability or default change.
    const props = typeDef.properties as TSNode[];
    let emitted = false;
    const unread = (node: TSNode, attribute: string): void => {
      warnings.push({
        filePath,
        line: node.loc?.start?.line ?? 0,
        column: node.loc?.start?.column ?? 0,
        message: `changeColumn attribute "${attribute}" for "${tableName}"."${colName}" was not analyzed, manual review required`,
        unanalyzable: true,
      });
    };
    for (const prop of props) {
      if (prop.type !== 'Property') {
        pushUnreadAttributes(warnings, filePath, prop);
        emitted = true;
        continue;
      }
      const key = prop.key as TSNode;
      const keyName = key.type === 'Identifier' ? (key.name as string) : null;
      const value = prop.value as TSNode;
      if (keyName === 'type') {
        const resolved = resolveSequelizeType(value);
        if (resolved) {
          sql.push(`ALTER TABLE "${tableName}" ALTER COLUMN "${colName}" TYPE ${resolved}`);
        } else {
          unread(value, 'type');
        }
        emitted = true;
      } else if (keyName === 'allowNull' && value.type === 'Literal') {
        if (value.value === false) {
          sql.push(`ALTER TABLE "${tableName}" ALTER COLUMN "${colName}" SET NOT NULL`);
          emitted = true;
        } else if (value.value === true) {
          sql.push(`ALTER TABLE "${tableName}" ALTER COLUMN "${colName}" DROP NOT NULL`);
          emitted = true;
        }
      } else if (keyName === 'defaultValue') {
        const def = sequelizeDefaultToSql(value);
        if (def !== null && def !== CLIENT_SIDE_DEFAULT) {
          sql.push(`ALTER TABLE "${tableName}" ALTER COLUMN "${colName}" SET DEFAULT ${def}`);
          emitted = true;
        }
      } else if (keyName === 'unique' && value.type === 'Literal') {
        if (value.value === true) sql.push(`ALTER TABLE "${tableName}" ADD UNIQUE ("${colName}")`);
        emitted = true;
      } else if (keyName !== 'comment' && keyName !== 'field' && keyName !== 'onDelete' && keyName !== 'onUpdate' &&
        !(value.type === 'Literal' && value.value === false)) {
        // references adds a foreign key, autoIncrement a sequence default: neither is transpiled.
        unread(prop, keyName ?? '<computed>');
        emitted = true;
      }
    }
    if (!emitted) {
      warnings.push({
        filePath,
        line: typeDef.loc?.start?.line ?? 0,
        column: typeDef.loc?.start?.column ?? 0,
        message: `Could not resolve any attribute in changeColumn for "${tableName}"."${colName}": cannot statically analyze`,
        unanalyzable: true,
      });
    }
  } else {
    warnings.push({
      filePath,
      line: typeDef.loc?.start?.line ?? 0,
      column: typeDef.loc?.start?.column ?? 0,
      message: `Unsupported type argument in changeColumn for "${tableName}"."${colName}": cannot statically analyze`,
      unanalyzable: true,
    });
  }

  return { sql, warnings };
}

function transpileAddIndex(args: TSNode[], filePath: string): TranspileResult {
  const sql: string[] = [];
  const warnings: ExtractionWarning[] = [];
  if (args.length < 2) {
    warnings.push({
      filePath,
      line: args[0]?.loc?.start?.line ?? 0,
      column: args[0]?.loc?.start?.column ?? 0,
      message: `addIndex() called with ${args.length} arguments (expected 2): cannot transpile, manual review required`,
      unanalyzable: true,
    });
    return { sql, warnings };
  }
  const tableName = getStringArg(args[0]);
  if (!tableName) {
    warnings.push({
      filePath,
      line: args[0].loc?.start?.line ?? 0,
      column: args[0].loc?.start?.column ?? 0,
      message: 'Dynamic table name in addIndex: cannot statically analyze',
      unanalyzable: true,
    });
    return { sql, warnings };
  }

  const colsArg = args[1];
  if (colsArg.type !== 'ArrayExpression') {
    warnings.push({
      filePath,
      line: colsArg.loc?.start?.line ?? 0,
      column: colsArg.loc?.start?.column ?? 0,
      message: 'Non-array columns argument in addIndex: cannot transpile, manual review required',
      unanalyzable: true,
    });
    return { sql, warnings };
  }

  const cols = (colsArg.elements as TSNode[]).map((e) => getStringArg(e));
  const unresolvedCols = cols.filter((c): c is null => c === null).length;
  const resolvedCols = cols.filter((c): c is string => c !== null);
  if (resolvedCols.length === 0 || unresolvedCols > 0) {
    warnings.push({
      filePath,
      line: colsArg.loc?.start?.line ?? 0,
      column: colsArg.loc?.start?.column ?? 0,
      message: 'Dynamic or partially resolved columns in addIndex: cannot transpile safely',
      unanalyzable: true,
    });
    return { sql, warnings };
  }

  // Parse options (third argument)
  let concurrently = false;
  let unique = false;
  let idxName = `idx_${tableName}_${resolvedCols.join('_')}`;
  let unsupportedOption = false;

  if (args.length >= 3 && args[2].type === 'ObjectExpression') {
    for (const prop of args[2].properties as TSNode[]) {
      if (prop.type !== 'Property') continue;
      const key = prop.key as TSNode;
      const keyName = key.type === 'Identifier' ? (key.name as string) : null;
      const value = prop.value as TSNode;
      if (keyName && !['concurrently', 'unique', 'name'].includes(keyName)) {
        unsupportedOption = true;
        continue;
      }
      if (keyName === 'concurrently' && value.type === 'Literal' && value.value === true) {
        concurrently = true;
      }
      if (keyName === 'unique' && value.type === 'Literal' && value.value === true) {
        unique = true;
      }
      if (keyName === 'name') {
        const name = getStringArg(value);
        if (name) idxName = name;
      }
    }
  }

  if (unsupportedOption) {
    warnings.push({
      filePath,
      line: args[2].loc?.start?.line ?? 0,
      column: args[2].loc?.start?.column ?? 0,
      message: 'Unsupported addIndex() options such as partial index predicates cannot be transpiled safely',
      unanalyzable: true,
    });
    return { sql, warnings };
  }

  const parts = ['CREATE'];
  if (unique) parts.push('UNIQUE');
  parts.push('INDEX');
  if (concurrently) parts.push('CONCURRENTLY');
  parts.push(`"${idxName}" ON "${tableName}" (${resolvedCols.map(c => `"${c}"`).join(', ')})`);
  sql.push(parts.join(' '));

  return { sql, warnings };
}

function transpileRemoveIndex(args: TSNode[], filePath: string): TranspileResult {
  const sql: string[] = [];
  const warnings: ExtractionWarning[] = [];
  if (args.length < 2) {
    warnings.push({
      filePath,
      line: args[0]?.loc?.start?.line ?? 0,
      column: args[0]?.loc?.start?.column ?? 0,
      message: `removeIndex() called with ${args.length} arguments (expected 2): cannot transpile, manual review required`,
      unanalyzable: true,
    });
    return { sql, warnings };
  }
  const tableName = getStringArg(args[0]);
  if (!tableName) {
    warnings.push({
      filePath,
      line: args[0].loc?.start?.line ?? 0,
      column: args[0].loc?.start?.column ?? 0,
      message: 'Dynamic table name in removeIndex: cannot statically analyze',
      unanalyzable: true,
    });
    return { sql, warnings };
  }

  // Second arg can be string (index name) or array (columns)
  const secondArg = args[1];
  if (secondArg.type === 'Literal' && typeof secondArg.value === 'string') {
    sql.push(`DROP INDEX "${secondArg.value}"`);
  } else if (secondArg.type === 'ArrayExpression') {
    const cols = (secondArg.elements as TSNode[]).map((e) => getStringArg(e));
    if (cols.some((col) => col === null)) {
      warnings.push({
        filePath,
        line: secondArg.loc?.start?.line ?? 0,
        column: secondArg.loc?.start?.column ?? 0,
        message: 'Dynamic or partially resolved columns in removeIndex: cannot transpile safely',
        unanalyzable: true,
      });
      return { sql, warnings };
    }
    const resolvedCols = cols.filter((col): col is string => col !== null);
    if (resolvedCols.length > 0) {
      const idxName = `idx_${tableName}_${resolvedCols.join('_')}`;
      sql.push(`DROP INDEX "${idxName}"`);
    }
  }

  return { sql, warnings };
}

function transpileDropTable(args: TSNode[], filePath: string): TranspileResult {
  const sql: string[] = [];
  const warnings: ExtractionWarning[] = [];
  if (args.length < 1) {
    warnings.push({
      filePath,
      line: 0,
      column: 0,
      message: `dropTable() called with ${args.length} arguments (expected 1): cannot transpile, manual review required`,
      unanalyzable: true,
    });
    return { sql, warnings };
  }
  const tableName = getStringArg(args[0]);
  if (tableName) {
    sql.push(`DROP TABLE IF EXISTS "${tableName}"`);
  } else {
    warnings.push({
      filePath,
      line: args[0].loc?.start?.line ?? 0,
      column: args[0].loc?.start?.column ?? 0,
      message: 'Dynamic table name in dropTable: cannot statically analyze',
      unanalyzable: true,
    });
  }
  return { sql, warnings };
}

function transpileRenameTable(args: TSNode[], filePath: string): TranspileResult {
  const sql: string[] = [];
  const warnings: ExtractionWarning[] = [];
  if (args.length < 2) {
    warnings.push({
      filePath,
      line: args[0]?.loc?.start?.line ?? 0,
      column: args[0]?.loc?.start?.column ?? 0,
      message: `renameTable() called with ${args.length} arguments (expected 2): cannot transpile, manual review required`,
      unanalyzable: true,
    });
    return { sql, warnings };
  }
  const from = getStringArg(args[0]);
  const to = getStringArg(args[1]);
  if (from && to) {
    sql.push(`ALTER TABLE "${from}" RENAME TO "${to}"`);
  } else {
    warnings.push({
      filePath,
      line: args[0].loc?.start?.line ?? 0,
      column: args[0].loc?.start?.column ?? 0,
      message: 'Dynamic table name in renameTable: cannot statically analyze',
      unanalyzable: true,
    });
  }
  return { sql, warnings };
}

function transpileAddConstraint(args: TSNode[], filePath: string): TranspileResult {
  const sql: string[] = [];
  const warnings: ExtractionWarning[] = [];

  if (args.length < 2) {
    warnings.push({
      filePath,
      line: args[0]?.loc?.start?.line ?? 0,
      column: args[0]?.loc?.start?.column ?? 0,
      message: `addConstraint() called with ${args.length} arguments (expected 2): cannot transpile, manual review required`,
      unanalyzable: true,
    });
    return { sql, warnings };
  }
  const tableName = getStringArg(args[0]);
  if (!tableName) {
    warnings.push({
      filePath,
      line: args[0].loc?.start?.line ?? 0,
      column: args[0].loc?.start?.column ?? 0,
      message: 'Dynamic table name in addConstraint, cannot statically analyze',
      unanalyzable: true,
    });
    return { sql, warnings };
  }

  const optsArg = args[1];
  if (optsArg.type !== 'ObjectExpression') {
    warnings.push({
      filePath,
      line: optsArg.loc?.start?.line ?? 0,
      column: optsArg.loc?.start?.column ?? 0,
      message: 'Non-object options in addConstraint, cannot transpile',
      unanalyzable: true,
    });
    return { sql, warnings };
  }

  const props = optsArg.properties as TSNode[];
  let constraintType = '';
  let constraintName = '';
  let fields: string[] = [];
  let refTable = '';
  let refFields: string[] = [];
  let onDelete = '';
  let onUpdate = '';
  let unresolvedForeignKey = false;

  for (const prop of props) {
    if (prop.type !== 'Property') continue;
    const key = prop.key as TSNode;
    const keyName = key.type === 'Identifier' ? (key.name as string) : null;
    const value = prop.value as TSNode;

    switch (keyName) {
      case 'type':
        constraintType = getStringArg(value)?.toLowerCase() ?? '';
        break;
      case 'name':
        constraintName = getStringArg(value) ?? '';
        break;
      case 'fields':
        if (value.type === 'ArrayExpression') {
          const parsedFields = (value.elements as TSNode[]).map((e) => getStringArg(e));
          if (parsedFields.some((field) => field === null)) {
            unresolvedForeignKey = true;
          }
          fields = parsedFields.filter((c): c is string => c !== null);
        }
        break;
      case 'references':
        if (value.type === 'ObjectExpression') {
          let sawTable = false;
          let sawField = false;
          for (const refProp of value.properties as TSNode[]) {
            if (refProp.type !== 'Property') continue;
            const rk = refProp.key as TSNode;
            const rv = refProp.value as TSNode;
            const rkName = rk.type === 'Identifier' ? (rk.name as string) : null;
            if (rkName === 'table') {
              sawTable = true;
              const resolvedTable = getStringArg(rv);
              if (resolvedTable) refTable = resolvedTable;
              else unresolvedForeignKey = true;
            }
            if (rkName === 'field') {
              sawField = true;
              const f = getStringArg(rv);
              if (f) refFields = [f];
              else unresolvedForeignKey = true;
            }
            if (rkName === 'fields' && rv.type === 'ArrayExpression') {
              const parsedRefFields = (rv.elements as TSNode[]).map((e) => getStringArg(e));
              if (parsedRefFields.some((field) => field === null)) {
                unresolvedForeignKey = true;
              }
              refFields = parsedRefFields.filter((c): c is string => c !== null);
            }
          }
          if (!sawTable || (!sawField && refFields.length === 0)) {
            unresolvedForeignKey = true;
          }
        } else {
          unresolvedForeignKey = true;
        }
        break;
      case 'onDelete': {
        const act = getStringArg(value)?.toUpperCase() ?? '';
        if (FK_ACTIONS.has(act)) onDelete = act;
        break;
      }
      case 'onUpdate': {
        const act = getStringArg(value)?.toUpperCase() ?? '';
        if (FK_ACTIONS.has(act)) onUpdate = act;
        break;
      }
    }
  }

  if (fields.length === 0 || unresolvedForeignKey) {
    if (constraintType === 'foreign key') {
      warnings.push({
        filePath,
        line: optsArg.loc?.start?.line ?? 0,
        column: optsArg.loc?.start?.column ?? 0,
        message: 'Foreign key constraint metadata could not be fully resolved: cannot transpile safely',
        unanalyzable: true,
      });
    }
    return { sql, warnings };
  }

  const quotedFields = fields.map(f => `"${f}"`).join(', ');
  const nameClause = constraintName ? `"${constraintName}" ` : '';

  switch (constraintType) {
    case 'unique':
      sql.push(`ALTER TABLE "${tableName}" ADD CONSTRAINT ${nameClause}UNIQUE (${quotedFields})`);
      break;
    case 'foreign key':
      if (refTable && refFields.length > 0) {
        const quotedRefFields = refFields.map(f => `"${f}"`).join(', ');
        let fkSql = `ALTER TABLE "${tableName}" ADD CONSTRAINT ${nameClause}FOREIGN KEY (${quotedFields}) REFERENCES "${refTable}" (${quotedRefFields})`;
        if (onDelete) fkSql += ` ON DELETE ${onDelete}`;
        if (onUpdate) fkSql += ` ON UPDATE ${onUpdate}`;
        sql.push(fkSql);
      } else {
        warnings.push({
          filePath,
          line: optsArg.loc?.start?.line ?? 0,
          column: optsArg.loc?.start?.column ?? 0,
          message: 'Foreign key constraint metadata could not be fully resolved: cannot transpile safely',
          unanalyzable: true,
        });
      }
      break;
    case 'check':
      // A Sequelize CHECK constraint predicate is supplied as a Sequelize
      // `where` object, which pgfence cannot statically render to a SQL
      // expression. Emitting a placeholder predicate ("CHECK (...)" or
      // "CHECK WHERE ...") produces SQL that fails libpg-query parsing; because
      // the file's statements are parsed as one batch, that would void analysis
      // of every other (possibly dangerous) statement in the migration. Fail
      // closed: surface the CHECK as unanalyzable and emit no SQL.
      warnings.push({
        filePath,
        line: optsArg.loc?.start?.line ?? 0,
        column: optsArg.loc?.start?.column ?? 0,
        message:
          'CHECK constraint predicate is not statically resolvable from this Sequelize migration; manual review required',
        unanalyzable: true,
      });
      break;
    default:
      if (constraintType) {
        sql.push(`ALTER TABLE "${tableName}" ADD CONSTRAINT ${nameClause}${constraintType.toUpperCase()} (${quotedFields})`);
      }
      break;
  }

  return { sql, warnings };
}

function transpileRemoveConstraint(args: TSNode[], filePath: string): TranspileResult {
  const sql: string[] = [];
  const warnings: ExtractionWarning[] = [];

  if (args.length < 2) {
    warnings.push({
      filePath,
      line: args[0]?.loc?.start?.line ?? 0,
      column: args[0]?.loc?.start?.column ?? 0,
      message: `removeConstraint() called with ${args.length} arguments (expected 2): cannot transpile, manual review required`,
      unanalyzable: true,
    });
    return { sql, warnings };
  }
  const tableName = getStringArg(args[0]);
  const constraintName = getStringArg(args[1]);
  if (tableName && constraintName) {
    sql.push(`ALTER TABLE "${tableName}" DROP CONSTRAINT "${constraintName}"`);
  } else {
    warnings.push({
      filePath,
      line: args[0].loc?.start?.line ?? 0,
      column: args[0].loc?.start?.column ?? 0,
      message: 'Dynamic table/constraint name in removeConstraint, cannot statically analyze',
      unanalyzable: true,
    });
  }
  return { sql, warnings };
}
