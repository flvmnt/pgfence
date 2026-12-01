import { describe, it, expect } from 'vitest';
import { RULE_CATALOG } from '../src/rule-catalog.js';

describe('rule catalog descriptions agree with the rule code', () => {
  // AddEnumLabel() in pg_enum.c takes LockDatabaseObject(..., ExclusiveLock) on the
  // type on REL_11 and REL_17, and the rule reports LockMode.EXCLUSIVE. Before PG12
  // the statement also cannot run inside a transaction block.
  it('describes ALTER TYPE ADD VALUE as an EXCLUSIVE lock on the type, not ACCESS EXCLUSIVE', () => {
    const description = RULE_CATALOG['alter-enum-add-value'].description;
    expect(description).not.toContain('ACCESS EXCLUSIVE');
    expect(description).toContain('EXCLUSIVE lock on the type');
    expect(description).toContain('transaction block');
  });
});
