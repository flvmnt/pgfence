/**
 * Follows one timeout setting (lock_timeout or statement_timeout) through a migration, the way
 * PostgreSQL does: SET lasts for the session, SET LOCAL until the transaction ends, and a ROLLBACK
 * takes back a SET made inside the transaction.
 */

import type { ParsedStatement } from '../parser.js';

interface FunctionCallNode {
  FuncCall?: { funcname?: Array<{ String?: { sval?: string } }>; args?: unknown[] };
}

export interface TimeoutSetting {
  /** The new value, or null when the statement removes the setting (RESET, SET ... TO DEFAULT). */
  value: unknown[] | null;
  isLocal: boolean;
}

/** How `stmt` changes the setting `name`, or null when it does not. */
export function timeoutSettingOf(stmt: ParsedStatement, name: string): TimeoutSetting | null {
  if (stmt.nodeType === 'VariableSetStmt') {
    const node = stmt.node as { name?: string; kind?: string; args?: unknown[]; is_local?: boolean };
    if (node.kind === 'VAR_RESET_ALL') return { value: null, isLocal: false };
    if (node.name !== name) return null;
    const isValue = node.kind === undefined || node.kind === 'VAR_SET_VALUE';
    return { value: isValue ? node.args ?? [] : null, isLocal: node.is_local === true };
  }
  if (stmt.nodeType === 'DiscardStmt') {
    const target = (stmt.node as { target?: string }).target;
    // DISCARD_ALL is the enum's zero value, which protobuf may leave out.
    return target === undefined || target === 'DISCARD_ALL' ? { value: null, isLocal: false } : null;
  }
  if (stmt.nodeType === 'SelectStmt') {
    const targets = (stmt.node as { targetList?: Array<{ ResTarget?: { val?: FunctionCallNode } }> }).targetList ?? [];
    for (const target of targets) {
      const call = target.ResTarget?.val?.FuncCall;
      if (call?.funcname?.[call.funcname.length - 1]?.String?.sval !== 'set_config') continue;
      const [setting, value, local] = (call.args ?? []) as Array<{
        A_Const?: { sval?: { sval?: string }; boolval?: { boolval?: boolean } };
      }>;
      if (setting?.A_Const?.sval?.sval !== name) continue;
      return { value: [value], isLocal: local?.A_Const?.boolval?.boolval === true };
    }
  }
  return null;
}

export class TimeoutTracker {
  private session = false;
  private sessionAtBegin = false;
  private local: boolean | null = null;
  /** Statement index of the last SET to a value, -1 when there was none. */
  lastSetIndex = -1;
  /** Whether the last statement that touched the setting gave it a value. */
  lastWasSet = false;

  /** Whether the setting is in force for the next statement. */
  get active(): boolean {
    return this.local ?? this.session;
  }

  apply(setting: TimeoutSetting, index: number): void {
    const isSet = setting.value !== null;
    if (setting.isLocal) this.local = isSet;
    else {
      this.session = isSet;
      this.local = null;
    }
    this.lastWasSet = isSet;
    if (isSet) this.lastSetIndex = index;
  }

  begin(): void {
    this.sessionAtBegin = this.session;
  }

  end(isRollback: boolean): void {
    if (isRollback) this.session = this.sessionAtBegin;
    this.sessionAtBegin = this.session;
    this.local = null;
  }
}
