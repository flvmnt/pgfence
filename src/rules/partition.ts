/**
 * Rule: Partition operations (ATTACH/DETACH)
 *
 * Detects:
 * - ATTACH PARTITION: HIGH risk, SHARE UPDATE EXCLUSIVE on parent (PG12+), ACCESS EXCLUSIVE on partition
 * - DETACH PARTITION (non-concurrent): HIGH risk, ACCESS EXCLUSIVE
 * - DETACH PARTITION CONCURRENTLY (PG14+): LOW risk, SHARE UPDATE EXCLUSIVE
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult, PgfenceConfig } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { sqlIdentifier, sqlRelation } from '../sql-names.js';

export function checkPartition(
  stmt: ParsedStatement,
  config: PgfenceConfig,
): CheckResult[] {
  if (stmt.nodeType !== 'AlterTableStmt') return [];

  const node = stmt.node as {
    relation: { schemaname?: string; relname: string };
    objtype?: string;
    cmds: Array<{
      AlterTableCmd: {
        subtype: string;
        def?: {
          PartitionCmd?: {
            name: { schemaname?: string; relname: string };
            concurrent?: boolean;
          };
        };
      };
    }>;
  };

  const parentTable = node.relation?.relname ?? null;
  const results: CheckResult[] = [];

  for (const cmd of node.cmds ?? []) {
    const sub = cmd.AlterTableCmd?.subtype;
    const partCmd = cmd.AlterTableCmd?.def?.PartitionCmd;
    const partName = partCmd?.name?.relname ?? '<unknown>';

    const parentSql = sqlRelation(node.relation);
    const partSql = sqlRelation(partCmd?.name);
    const checkSql = sqlIdentifier(`${partName}_partition_check`);

    // ALTER INDEX ... ATTACH PARTITION links an index that already exists. ATExecAttachPartitionIdx
    // (tablecmds.c) scans no rows: SHARE UPDATE EXCLUSIVE on the parent index, a brief ACCESS
    // EXCLUSIVE on the child index. It is the last step of the partitioned-index recipe.
    if (sub === 'AT_AttachPartition' && node.objtype === 'OBJECT_INDEX') {
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName: null,
        lockMode: LockMode.SHARE_UPDATE_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.SHARE_UPDATE_EXCLUSIVE),
        risk: RiskLevel.LOW,
        message: `ALTER INDEX "${parentTable}" ATTACH PARTITION "${partName}": catalog-only, no rows are scanned. The child index is locked briefly with ACCESS EXCLUSIVE`,
        ruleId: 'attach-partition',
      });
    } else if (sub === 'AT_AttachPartition') {
      const parentLock = config.minPostgresVersion >= 12
        ? LockMode.SHARE_UPDATE_EXCLUSIVE
        : LockMode.ACCESS_EXCLUSIVE;
      const lockNote = config.minPostgresVersion >= 12
        ? `SHARE UPDATE EXCLUSIVE lock on parent "${parentTable}" and ACCESS EXCLUSIVE lock on partition "${partName}"`
        : `ACCESS EXCLUSIVE lock on parent "${parentTable}" and ACCESS EXCLUSIVE lock on partition "${partName}"`;
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName: parentTable,
        lockMode: parentLock,
        blocks: getBlockedOperations(parentLock),
        risk: RiskLevel.HIGH,
        message: `ATTACH PARTITION "${partName}" to "${parentTable}": acquires ${lockNote} while validating the partition constraint. A default partition, if there is one, is locked with ACCESS EXCLUSIVE and scanned too`,
        ruleId: 'attach-partition',
        safeRewrite: {
          description: 'Add a CHECK constraint matching the partition bounds before attaching to skip the validation scan',
          steps: [
            `-- 1. Add a matching CHECK constraint on the partition (skips scan during ATTACH):`,
            `ALTER TABLE ${partSql} ADD CONSTRAINT ${checkSql} CHECK (...) NOT VALID;`,
            `ALTER TABLE ${partSql} VALIDATE CONSTRAINT ${checkSql};`,
            `-- 2. Attach the partition (will skip scan since CHECK matches):`,
            `ALTER TABLE ${parentSql} ATTACH PARTITION ${partSql} FOR VALUES ...;`,
            `-- 3. Drop the helper constraint (now redundant):`,
            `ALTER TABLE ${partSql} DROP CONSTRAINT ${checkSql};`,
          ],
        },
      });
    } else if (sub === 'AT_DetachPartition') {
      if (partCmd?.concurrent === true) {
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName: parentTable,
          lockMode: LockMode.SHARE_UPDATE_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.SHARE_UPDATE_EXCLUSIVE),
          risk: RiskLevel.LOW,
          message: `DETACH PARTITION CONCURRENTLY "${partName}" from "${parentTable}": acquires SHARE UPDATE EXCLUSIVE lock on the parent, which keeps serving reads and writes. The detached partition itself is locked with ACCESS EXCLUSIVE at the end`,
          ruleId: 'detach-partition-concurrent',
        });
      } else {
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName: parentTable,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.HIGH,
          message: `DETACH PARTITION "${partName}" from "${parentTable}": acquires ACCESS EXCLUSIVE lock on the parent table`,
          ruleId: 'detach-partition',
          safeRewrite: config.minPostgresVersion >= 14
            ? {
              description: 'Use DETACH PARTITION CONCURRENTLY (PG14+) to avoid ACCESS EXCLUSIVE lock',
              steps: [
                `ALTER TABLE ${parentSql} DETACH PARTITION ${partSql} CONCURRENTLY;`,
                `-- Note: DETACH CONCURRENTLY requires PG14+, must run outside a transaction block, and is rejected while the table has a default partition`,
              ],
            }
            : {
              description: 'Upgrade to PG14+ to use DETACH PARTITION CONCURRENTLY, or minimize lock duration',
              steps: [
                `SET lock_timeout = '2s';`,
                `${stmt.sql};`,
                `-- Retry in a loop if lock_timeout expires`,
              ],
            },
        });
      }
    }
  }

  return results;
}
