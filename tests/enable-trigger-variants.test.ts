import { describe, it, expect } from 'vitest';
import { RiskLevel, LockMode } from '../src/types.js';
import { checksFor, useTempDirs } from './helpers/accuracy.js';

useTempDirs();

describe('ENABLE REPLICA / ALWAYS TRIGGER (D6)', () => {
  it.each([
    ['ALTER TABLE t ENABLE REPLICA TRIGGER trg;', 'ENABLE REPLICA TRIGGER'],
    ['ALTER TABLE t ENABLE ALWAYS TRIGGER trg;', 'ENABLE ALWAYS TRIGGER'],
    ['ALTER TABLE t ENABLE TRIGGER trg;', 'ENABLE TRIGGER'],
    ['ALTER TABLE t ENABLE TRIGGER ALL;', 'ENABLE TRIGGER'],
  ])('flags %s at SHARE ROW EXCLUSIVE', async (sql, label) => {
    const checks = await checksFor(sql + '\n');
    const hit = checks.find((c) => c.ruleId === 'enable-disable-trigger');
    expect(hit).toBeDefined();
    expect(hit!.lockMode).toBe(LockMode.SHARE_ROW_EXCLUSIVE);
    expect(hit!.risk).toBe(RiskLevel.LOW);
    expect(hit!.message).toContain(label);
  });
});
