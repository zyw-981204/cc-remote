/**
 * 审计日志页：列出所有高危操作记录。
 *
 * UX：
 *   - 按 ts 倒序显示
 *   - 顶部 action filter 下拉 + 刷新 + 「加载更多」分页
 *   - 每条带 action 色块、ts 绝对时间、deviceId 短 hash、label、可展开 meta JSON
 */
import { useState } from "react";
import { useAudit, AUDIT_ACTIONS, type AuditEvent } from "../lib/audit";

const ACTION_COLOR: Record<string, string> = {
  spawn: "border-emerald-800 bg-emerald-950/50 text-emerald-300",
  kill: "border-amber-800 bg-amber-950/50 text-amber-300",
  "force-kill": "border-red-800 bg-red-950/50 text-red-300",
  adopt: "border-sky-800 bg-sky-950/50 text-sky-300",
  approve: "border-emerald-800 bg-emerald-950/50 text-emerald-300",
  kick: "border-red-800 bg-red-950/50 text-red-300",
  "token-refresh": "border-zinc-700 bg-zinc-900 text-zinc-400",
  "daemon-replaced": "border-orange-800 bg-orange-950/50 text-orange-300",
};

export function AuditPage() {
  const { events, loading, error, action, setAction, hasMore, loadMore, reload, rawCount } =
    useAudit();
  const [loadingMore, setLoadingMore] = useState(false);
  const filteredOut = action ? rawCount - events.length : 0;

  async function onLoadMore() {
    setLoadingMore(true);
    try {
      await loadMore();
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="mx-auto max-w-3xl px-4 py-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-medium text-zinc-200">审计日志</h2>
        <div className="flex items-center gap-2">
          <select
            value={action}
            onChange={(e) => setAction(e.target.value)}
            className="min-h-9 rounded border border-zinc-700 bg-zinc-900 px-2 text-xs text-zinc-300"
          >
            <option value="">所有 action</option>
            {AUDIT_ACTIONS.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={reload}
            className="inline-flex min-h-9 items-center rounded border border-zinc-700 px-3 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            ↻ 刷新
          </button>
        </div>
      </div>
      <p className="mb-3 text-xs text-zinc-500">
        所有高危操作（spawn / kill / approve / kick 等）落在 Worker KV，TTL 30 天。
        过滤在浏览器做，「加载更多」会从后端拉下一页原始数据后再过滤。
        {action && filteredOut > 0 && (
          <span className="ml-1 text-zinc-400">
            （当前页隐藏了 {filteredOut} 条非 {action} 记录）
          </span>
        )}
      </p>
      {error && (
        <div className="mb-3 rounded border border-red-900 bg-red-950 px-3 py-2 text-sm text-red-200">
          加载失败：{error}
        </div>
      )}
      <ul className="divide-y divide-zinc-800 overflow-hidden rounded-lg border border-zinc-800">
        {loading && events.length === 0 && (
          <li className="px-4 py-3 text-base text-zinc-500 md:text-sm">加载中…</li>
        )}
        {!loading && events.length === 0 && (
          <li className="px-4 py-3 text-base text-zinc-500 md:text-sm">
            还没有审计记录。做点操作（spawn / kick）然后刷新即可看到。
          </li>
        )}
        {events.map((ev) => (
          <AuditRow
            key={`${ev.ts}:${ev.action}:${ev.deviceId ?? ""}:${ev.sessionId ?? ""}`}
            event={ev}
          />
        ))}
      </ul>
      {hasMore && (
        <div className="mt-3 flex justify-center">
          <button
            type="button"
            onClick={onLoadMore}
            disabled={loadingMore}
            className="inline-flex min-h-9 items-center rounded border border-zinc-700 px-4 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
          >
            {loadingMore ? "加载中…" : "加载更多"}
          </button>
        </div>
      )}
    </div>
  );
}

function AuditRow({ event }: { event: AuditEvent }) {
  const [expanded, setExpanded] = useState(false);
  const hasMeta = event.meta && Object.keys(event.meta).length > 0;
  const colorCls = ACTION_COLOR[event.action] ?? "border-zinc-700 bg-zinc-900 text-zinc-400";

  return (
    <li className="px-4 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <span
            className={
              "shrink-0 rounded border px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide " +
              colorCls
            }
          >
            {event.action}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {event.daemonName && (
                <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                  [{event.daemonName}]
                </span>
              )}
              {event.label && (
                <span className="truncate text-zinc-200">{event.label}</span>
              )}
              {event.deviceId && (
                <span className="font-mono text-[10px] text-zinc-500">
                  device {event.deviceId.slice(0, 8)}
                </span>
              )}
              {event.sessionId && (
                <span className="font-mono text-[10px] text-zinc-500">
                  session {event.sessionId.slice(0, 8)}
                </span>
              )}
            </div>
            {hasMeta && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="mt-1 text-[10px] text-zinc-500 underline-offset-2 hover:text-zinc-300 hover:underline"
              >
                {expanded ? "收起 meta" : "展开 meta"}
              </button>
            )}
            {expanded && hasMeta && (
              <pre className="mt-1 max-h-48 overflow-auto rounded bg-zinc-900 p-2 font-mono text-[10px] text-zinc-400">
                {JSON.stringify(event.meta, null, 2)}
              </pre>
            )}
          </div>
        </div>
        <span className="shrink-0 font-mono text-[10px] text-zinc-500">
          {formatAt(event.ts)}
        </span>
      </div>
    </li>
  );
}

function formatAt(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hhmmss = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (sameDay) return hhmmss;
  const sameYear = d.getFullYear() === now.getFullYear();
  if (sameYear)
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmmss}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmmss}`;
}
