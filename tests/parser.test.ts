import { describe, it, expect } from 'vitest';
import { parseSQL, makePreview } from '../src/parser.js';

describe('parser', () => {
    it('should format long SQL statements correctly', () => {
        const longSql = 'SELECT * FROM users WHERE id = 1 AND status = active AND role = admin AND ' + 'a'.repeat(90);
        const preview = makePreview(longSql, 50);
        expect(preview.length).toBeLessThanOrEqual(50);
        expect(preview).toMatch(/.*\.\.\.$/);
    });

    it('should trim comments correctly', () => {
        const sql = '/* block comment */ SELECT * FROM -- inline comment\n users;';
        const preview = makePreview(sql);
        expect(preview).toBe('SELECT * FROM users;');
    });

    it('should parse single statements', async () => {
        const ast = await parseSQL('SELECT 1;');
        expect(ast.length).toBe(1);
        expect(ast[0].nodeType).toBe('SelectStmt');
        expect(ast[0].sql).toBe('SELECT 1');
    });

    it('should detect parsing errors', async () => {
        await expect(parseSQL('THIS IS NOT SQL;')).rejects.toThrow();
    });

    it('should return correct character offsets for multi-statement SQL', async () => {
        const sql = 'SELECT 1;\nALTER TABLE t ADD COLUMN c int;';
        const stmts = await parseSQL(sql);
        expect(stmts.length).toBe(2);
        expect(stmts[0].startOffset).toBe(0);
        // Offsets should not overlap and should cover the statement text
        expect(stmts[0].endOffset).toBeLessThanOrEqual(stmts[1].startOffset);
        expect(sql.slice(stmts[0].startOffset, stmts[0].endOffset)).toContain('SELECT 1');
        expect(sql.slice(stmts[1].startOffset, stmts[1].endOffset)).toContain('ALTER TABLE');
        expect(stmts[1].endOffset).toBeLessThanOrEqual(sql.length);
    });

    it('should handle multi-byte UTF-8 characters in offset calculation', async () => {
        // CJK chars (3 bytes each in UTF-8) would shift byte offsets
        const sql = "SELECT '日本語'; SELECT 2;";
        const stmts = await parseSQL(sql);
        expect(stmts.length).toBe(2);
        // Second statement should start at the correct character index
        const secondStart = stmts[1].startOffset;
        // The character at secondStart should be 'S' (start of SELECT 2)
        // or a space before it
        const charAtStart = sql[secondStart];
        expect([' ', 'S']).toContain(charAtStart);
        // The extracted SQL should contain SELECT 2
        expect(stmts[1].sql).toContain('SELECT 2');
    });

    it('should assign endOffset = sql.length for last statement without stmt_len', async () => {
        const sql = 'SELECT 1';
        const stmts = await parseSQL(sql);
        expect(stmts.length).toBe(1);
        expect(stmts[0].startOffset).toBe(0);
        expect(stmts[0].endOffset).toBe(sql.length);
    });

  it('does not apply a trailing same-line ignore comment to the next statement', async () => {
    const stmts = await parseSQL(
      'CREATE INDEX idx_a ON t (x); -- pgfence-ignore\nDROP TABLE users;\n',
    );
    expect(stmts).toHaveLength(2);
    expect(stmts[1].nodeType).toBe('DropStmt');
    expect(stmts[1].ignoredRules).toBeUndefined();
  });

  it('still applies an ignore comment on its own line to the next statement', async () => {
    const stmts = await parseSQL(
      'CREATE INDEX idx_a ON t (x); -- unrelated note\n-- pgfence-ignore: drop-table\nDROP TABLE users;\n',
    );
    expect(stmts[1].ignoredRules).toEqual(['drop-table']);
  });

  // libpg-query 18 starts a statement at its first token; pgfence rebuilds the
  // range from the end of the previous semicolon so leading comments (and the
  // ignore directives in them) stay attached to the statement they precede.
  it('keeps leading comments inside the statement range', async () => {
    const sql = "SET lock_timeout = '2s';\n-- note; with a semicolon\n/* block ; */\n-- pgfence-ignore\nDROP TABLE users;\n";
    const stmts = await parseSQL(sql);
    expect(stmts).toHaveLength(2);
    expect(stmts[0].startOffset).toBe(0);
    expect(sql.slice(stmts[0].startOffset, stmts[0].endOffset)).toBe("SET lock_timeout = '2s'");
    expect(sql.slice(stmts[1].startOffset, stmts[1].endOffset).trim()).toBe(
      '-- note; with a semicolon\n/* block ; */\n-- pgfence-ignore\nDROP TABLE users',
    );
    expect(stmts[1].ignoredRules).toEqual(['*']);
  });

  it('computes statement offsets in characters for multibyte input', async () => {
    const sql = "COMMENT ON TABLE t IS 'caf\u00e9';\n  SELECT 1;";
    const stmts = await parseSQL(sql);
    expect(sql.slice(stmts[1].startOffset, stmts[1].endOffset).trim()).toBe('SELECT 1');
  });
});
