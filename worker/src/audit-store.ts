/**
 * Audit log storage (DO state.storage 单一源).
 *
 * 历史：
 *  - Phase 6 (spec 2026-05-24)：读路径迁 DO storage（解决配额）。
 *  - Phase 7：所有外部存储退场，audit 读写均走 DO state.storage。
 *  - Phase 8 (cleanup)：legacy 外部存储 API + migration 一次性 helper 全部移除。
 *
 * Key 格式：`audit:<revTs>:<rand8>`，revTs 让 lex asc 排序 == 时间倒序。
 */

export interface AuditEvent {
  ts: number;
  action: string;
  deviceId?: string;
  sessionId?: string;
  label?: string;
  /** 多 daemon 联邦：标注操作源自哪台 daemon。旧 entry 无此字段 fallback "unknown"。 */
  daemonName?: string;
  meta?: Record<string, unknown>;
}

// rev-ts lets DO storage list return newest-first (lexicographic on inverted timestamp)
function revTs(ts: number): string {
  return String(Number.MAX_SAFE_INTEGER - ts).padStart(16, "0");
}

function rand8(): string {
  return crypto.randomUUID().slice(0, 8);
}

/** Build canonical audit key from event timestamp. */
function auditKey(ts: number): string {
  return `audit:${revTs(ts)}:${rand8()}`;
}

export interface ListAuditOpts {
  limit?: number;
  cursor?: string;
}

/**
 * DO 内写一条 audit。Key 用 `audit:<revTs>:<rand8>`。
 * DO storage put 是事务性的，不会丢；不消耗 KV 配额。
 */
export async function addAuditDO(
  state: DurableObjectState,
  event: AuditEvent,
): Promise<void> {
  try {
    const ts = event.ts ?? Date.now();
    const key = auditKey(ts);
    await state.storage.put(key, { ...event, ts });
  } catch (e) {
    console.error("audit write (DO) failed", e);
  }
}

/**
 * DO storage list audit (newest first via revTs key ordering).
 *
 * 分页：用 cursor = 下一页 start key。简化用 limit+1 trick —— 多取一条，
 * 第 limit+1 条的 key 作为 next cursor（DO `start` 是 inclusive）。
 *
 * 兼容：legacy `audit:migrated:*` marker key（Phase 6/7 migration 残留）被 filter 掉，
 * 避免当作 event 返回。
 */
export async function listAuditDO(
  state: DurableObjectState,
  opts: ListAuditOpts,
): Promise<{ events: AuditEvent[]; cursor: string }> {
  const limit = Math.min(opts.limit ?? 100, 500);
  const start = opts.cursor || undefined;

  const map = await state.storage.list<AuditEvent>({
    prefix: "audit:",
    start,
    limit: limit + 1,
  });

  const entries = Array.from(map.entries());

  // 排除 legacy migration marker key（Phase 6/7 残留）。
  const eventEntries = entries.filter(([k]) => !k.startsWith("audit:migrated:"));

  const hasMore = eventEntries.length > limit;
  const trimmed = eventEntries.slice(0, limit);
  const nextCursor = hasMore ? eventEntries[limit]![0] : "";

  const events = trimmed.map(([, v]) => v).sort((a, b) => b.ts - a.ts);

  return { events, cursor: nextCursor };
}
