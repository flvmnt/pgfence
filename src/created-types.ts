/**
 * Types and domains created by the statements being analyzed.
 *
 * Used so that ADD COLUMN of a type created earlier in the same migration (most
 * often an enum from CREATE TYPE ... AS ENUM) is resolved instead of being
 * reported as an unresolved custom type.
 */

import type { ParsedStatement } from './parser.js';

interface TypeNameLike {
  names?: Array<{ String?: { sval?: string } }>;
}

/** Name parts of a TypeName AST node (`pg_catalog`, `int4`), empty when absent. */
export function typeNameParts(tn?: TypeNameLike | null): string[] {
  return (tn?.names ?? [])
    .map((part) => part.String?.sval)
    .filter((part): part is string => Boolean(part));
}

/**
 * Keys a CREATEd type is registered under. Schema-aware: a qualified creation
 * (`CREATE TYPE billing.status`) is only reachable by the same qualified name.
 * An unqualified creation, or one in `public` (the default search_path schema),
 * is also reachable unqualified. The bare name of a non-public schema is NOT
 * registered, otherwise `billing.status` would make an unrelated `status`
 * reference look resolved.
 */
function createdTypeKeys(parts: string[]): string[] {
  return knownTypeLookupKeys(parts);
}

/**
 * Keys a type REFERENCE is looked up under in the known-type set. A qualified
 * reference only matches the same qualified name (or an unqualified/public
 * creation when it names `public`); an unqualified reference only matches an
 * unqualified or public creation. search_path is deliberately not modelled: a
 * miss reports the type as unresolved, which is the safe direction.
 */
export function knownTypeLookupKeys(parts: string[]): string[] {
  if (parts.length === 0) return [];
  const name = parts[parts.length - 1].toLowerCase();
  if (parts.length === 1) return [name];
  const schema = parts[parts.length - 2].toLowerCase();
  return schema === 'public' ? [`${schema}.${name}`, name] : [`${schema}.${name}`];
}

/**
 * Keys a constrained domain is registered and looked up under. Deliberately NOT
 * schema-aware: flagging a column whose unqualified type might be a constrained
 * domain in another schema is the fail-closed direction.
 */
export function constrainedDomainKeys(parts: string[]): string[] {
  if (parts.length === 0) return [];
  const exact = parts.join('.').toLowerCase();
  const bare = parts[parts.length - 1].toLowerCase();
  return exact === bare ? [bare] : [exact, bare];
}

/** True for a PostgreSQL built-in type (or anything in pg_catalog/information_schema). */
export function isBuiltinTypeParts(parts: string[]): boolean {
  if (parts.length === 0) return false;
  if (parts.length > 1) return parts[0] === 'pg_catalog' || parts[0] === 'information_schema';
  return BUILTIN_TYPE_NAMES.has(parts[0]) || EXTENSION_BASE_TYPES.has(parts[0]);
}

function stringParts(names: unknown): string[] {
  if (!Array.isArray(names)) return [];
  return (names as Array<{ String?: { sval?: string } }>)
    .map((part) => part.String?.sval)
    .filter((part): part is string => Boolean(part));
}

export interface CreatedTypeState {
  constrainedDomains: Set<string>;
  knownTypes: Set<string>;
}

interface DomainConstraintNode {
  Constraint?: { contype?: string };
}

/**
 * Collect user types created by CREATE TYPE (enum, composite, range) and
 * CREATE DOMAIN statements. Domains with constraints are additionally reported
 * as constrained, because adding such a column validates existing rows.
 *
 * `prior` is what earlier files of the run (and a schema snapshot) already
 * established; it is only used to resolve the base type of a domain.
 *
 * Domain rules (fail closed):
 * - A domain is known-unconstrained only over a builtin base, or over a base
 *   that is itself known and not constrained, with no constraints of its own.
 * - A domain over a constrained domain is constrained.
 * - A domain over an unresolvable non-builtin base is NOT registered as known,
 *   so a column of that type stays unresolved.
 * - ALTER DOMAIN ... ADD CONSTRAINT / SET NOT NULL constrains the domain
 *   (even one this run did not create). Dropping a constraint never clears it:
 *   another constraint may remain, so the domain stays constrained.
 */
export function collectCreatedTypes(
  stmts: ParsedStatement[],
  prior?: Partial<CreatedTypeState>,
): CreatedTypeState {
  const constrainedDomains = new Set<string>();
  const knownTypes = new Set<string>();
  const isKnown = (parts: string[]): boolean =>
    knownTypeLookupKeys(parts).some((key) => knownTypes.has(key) || prior?.knownTypes?.has(key));
  const isConstrained = (parts: string[]): boolean =>
    constrainedDomainKeys(parts).some((key) => constrainedDomains.has(key) || prior?.constrainedDomains?.has(key));
  for (const stmt of stmts) {
    let parts: string[] = [];
    let register = true;
    switch (stmt.nodeType) {
      case 'CreateEnumStmt':
      case 'CreateRangeStmt':
        parts = stringParts((stmt.node as { typeName?: unknown }).typeName);
        break;
      case 'CompositeTypeStmt': {
        const typevar = (stmt.node as { typevar?: { schemaname?: string; relname?: string } }).typevar;
        if (typevar?.relname) {
          parts = typevar.schemaname ? [typevar.schemaname, typevar.relname] : [typevar.relname];
        }
        break;
      }
      case 'CreateDomainStmt': {
        const node = stmt.node as {
          domainname?: unknown;
          typeName?: TypeNameLike;
          constraints?: DomainConstraintNode[];
        };
        parts = stringParts(node.domainname);
        const base = typeNameParts(node.typeName);
        const ownConstraint = (node.constraints ?? []).some((constraint) => constraint.Constraint?.contype != null);
        const baseBuiltin = isBuiltinTypeParts(base);
        const baseConstrained = !baseBuiltin && isConstrained(base);
        if (ownConstraint || baseConstrained) {
          for (const key of constrainedDomainKeys(parts)) constrainedDomains.add(key);
        }
        // Over an unresolvable non-builtin base nothing proves the domain is
        // unconstrained, so it must not count as a resolved type.
        if (!baseBuiltin && !baseConstrained && !isKnown(base)) register = ownConstraint;
        break;
      }
      case 'AlterDomainStmt': {
        const node = stmt.node as { subtype?: string; typeName?: unknown };
        if (node.subtype === 'C' || node.subtype === 'O') {
          for (const key of constrainedDomainKeys(stringParts(node.typeName))) constrainedDomains.add(key);
        }
        continue;
      }
      default:
        break;
    }
    if (register) for (const key of createdTypeKeys(parts)) knownTypes.add(key);
  }
  return { constrainedDomains, knownTypes };
}

const BUILTIN_TYPE_NAMES: ReadonlySet<string> = new Set([
  'bool', 'boolean', 'bytea', 'date', 'uuid', 'xml', 'oid', 'name', 'refcursor',
  'bpchar', 'char', 'text', 'varchar', 'bit', 'varbit',
  'int', 'int2', 'int4', 'int8', 'integer', 'smallint', 'bigint',
  'serial', 'serial2', 'serial4', 'serial8', 'bigserial', 'smallserial',
  'numeric', 'decimal', 'float4', 'float8', 'money',
  'time', 'timetz', 'timestamp', 'timestamptz', 'interval',
  'json', 'jsonb', 'jsonpath',
  'inet', 'cidr', 'macaddr', 'macaddr8',
  'point', 'line', 'lseg', 'box', 'path', 'polygon', 'circle',
  'tsvector', 'tsquery', 'pg_lsn', 'pg_snapshot', 'txid_snapshot',
  'int4range', 'int8range', 'numrange', 'tsrange', 'tstzrange', 'daterange',
  'int4multirange', 'int8multirange', 'nummultirange', 'tsmultirange', 'tstzmultirange', 'datemultirange',
  'regclass', 'regcollation', 'regconfig', 'regdictionary', 'regnamespace', 'regoper', 'regoperator', 'regproc',
  'regprocedure', 'regrole', 'regtype',
]);

/** Base types of widely used extensions. A base type is never a constrained domain. */
const EXTENSION_BASE_TYPES: ReadonlySet<string> = new Set([
  'citext', 'hstore', 'ltree', 'lquery', 'ltxtquery', 'cube',
  'geometry', 'geography',
  'vector', 'halfvec', 'sparsevec',
]);
