/**
 * Types and domains created by the statements being analyzed.
 *
 * Used so that ADD COLUMN of a type created earlier in the same migration (most
 * often an enum from CREATE TYPE ... AS ENUM) is resolved instead of being
 * reported as an unresolved custom type.
 */

import type { ParsedStatement } from './parser.js';

function typeKeysFromNameParts(parts: string[]): string[] {
  if (parts.length === 0) return [];
  const exact = parts.join('.').toLowerCase();
  const bare = parts[parts.length - 1].toLowerCase();
  return exact === bare ? [bare] : [exact, bare];
}

function stringParts(names: unknown): string[] {
  if (!Array.isArray(names)) return [];
  return (names as Array<{ String?: { sval?: string } }>)
    .map((part) => part.String?.sval)
    .filter((part): part is string => Boolean(part));
}

/**
 * Collect user types created by CREATE TYPE (enum, composite, range) and
 * CREATE DOMAIN statements. Domains with constraints are additionally reported
 * as constrained, because adding such a column validates existing rows.
 */
export function collectCreatedTypes(stmts: ParsedStatement[]): {
  constrainedDomains: Set<string>;
  knownTypes: Set<string>;
} {
  const constrainedDomains = new Set<string>();
  const knownTypes = new Set<string>();
  for (const stmt of stmts) {
    let parts: string[] = [];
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
          constraints?: Array<{ Constraint?: { contype?: string } }>;
        };
        parts = stringParts(node.domainname);
        const hasConstraint = (node.constraints ?? []).some((constraint) => constraint.Constraint?.contype != null);
        if (hasConstraint) {
          for (const key of typeKeysFromNameParts(parts)) constrainedDomains.add(key);
        }
        break;
      }
      default:
        break;
    }
    for (const key of typeKeysFromNameParts(parts)) knownTypes.add(key);
  }
  return { constrainedDomains, knownTypes };
}
