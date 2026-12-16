/**
 * 审计日志 API：拉 worker /audit。
 *
 * Worker：GET /audit?limit=&cursor=&action= -> {events, cursor}
 *
 * 鉴权：bearer JWT。返回按 ts 倒序（worker 已排好）。
 * 每条 event 是 ts + action + 可选的 deviceId/label/sessionId/meta。
 */
import { useCallback, useEffect, useState } from "react";
import { useWsConfig } from "./ws";
import { resolveWorkerUrl } from "./token";

export interface AuditEvent {
  ts: number;
  action: string;
  deviceId?: string;
  sessionId?: string;
  label?: string;
  meta?: Record<string, unknown>;
  /** Phase 4：多 daemon 联邦 —— 标注操作来自哪台 daemon（旧 entry 无此字段）。 */
  daemonName?: string;
}

export interface AuditPage {
  events: AuditEvent[];
  cursor: string;
}

/**
 * 30s in-memory cache，止血 Cloudflare Workers KV list 配额（1000/day free tier）。
 * key = token + cursor，避免不同 token / 不同游标的 page 互相污染。
 * 手动刷新通过 clearAuditCache() 击穿。
 */
const AUDIT_CACHE_TTL_MS = 30_000;
const _auditCache = new Map<string, { at: number; page: AuditPage }>();

export function clearAuditCache(): void {
  _auditCache.clear();
}

/**
 * 拉一页 audit。注意：action 过滤是**客户端做**，不传服务端 —— 因为
 * Cloudflare KV 的 opaque cursor 没法表达"已返回 N 个过滤后的事件"，
 * 服务端过滤 + slice 会丢尾部数据（reviewer P1 + 实测验证）。
 *
 * force=true 强制击穿 cache（reload 用）。
 */
export async function fetchAudit(
  workerUrl: string,
  token: string,
  opts: { limit?: number; cursor?: string } = {},
  force = false,
): Promise<AuditPage> {
  const cacheKey = token + ":" + (opts.cursor ?? "");
  if (!force) {
    const hit = _auditCache.get(cacheKey);
    if (hit && Date.now() - hit.at < AUDIT_CACHE_TTL_MS) {
      return hit.page;
    }
  }
  const params = new URLSearchParams();
  if (opts.limit) params.set("limit", String(opts.limit));
  if (opts.cursor) params.set("cursor", opts.cursor);
  const qs = params.toString();
  const url = workerUrl.replace(/\/$/, "") + "/audit" + (qs ? "?" + qs : "");
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) throw new Error(`audit fetch failed: ${resp.status}`);
  const page = (await resp.json()) as AuditPage;
  _auditCache.set(cacheKey, { at: Date.now(), page });
  return page;
}

/**
 * Hook：拉第一页 + 提供 loadMore / setAction / reload。
 * 不自动轮询（审计日志查询频率低，手动刷新即可）。
 */
/**
 * action 过滤完全在客户端做（见 fetchAudit 注释）。
 * `events` 是已过滤的视图；`rawCount` 是后端实际加载的总条数（调试 / 提示用）。
 */
export function useAudit(): {
  events: AuditEvent[];
  loading: boolean;
  error: string | null;
  action: string;
  setAction: (a: string) => void;
  hasMore: boolean;
  loadMore: () => Promise<void>;
  reload: () => void;
  rawCount: number;
} {
  const token = useWsConfig((s) => s.token);
  const wsUrl = useWsConfig((s) => s.url);
  const [rawEvents, setRawEvents] = useState<AuditEvent[]>([]);
  const [cursor, setCursor] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<string>("");
  const [reloadTick, setReloadTick] = useState(0);

  const reload = useCallback(() => {
    clearAuditCache();
    setReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!token) {
      setLoading(false);
      setRawEvents([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const workerUrl = resolveWorkerUrl(wsUrl);
    fetchAudit(workerUrl, token, { limit: 100 })
      .then((page) => {
        if (cancelled) return;
        setRawEvents(page.events);
        setCursor(page.cursor);
        setError(null);
        setLoading(false);
      })
      .catch((e) => {
        if (cancelled) return;
        setError((e as Error).message);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // 注意：依赖里不包含 action —— 切换 filter 不重拉，只在客户端 filter view
  }, [token, wsUrl, reloadTick]);

  const loadMore = useCallback(async () => {
    if (!token || !cursor) return;
    const workerUrl = resolveWorkerUrl(wsUrl);
    const page = await fetchAudit(workerUrl, token, { limit: 100, cursor });
    setRawEvents((prev) => [...prev, ...page.events]);
    setCursor(page.cursor);
  }, [token, wsUrl, cursor]);

  // 客户端过滤
  const events = action ? rawEvents.filter((e) => e.action === action) : rawEvents;

  return {
    events,
    loading,
    error,
    action,
    setAction,
    hasMore: cursor !== "",
    loadMore,
    reload,
    rawCount: rawEvents.length,
  };
}

/** 所有 audit action 枚举（跟 worker 侧 addAudit call sites 保持同步）。 */
export const AUDIT_ACTIONS = [
  "spawn",
  "kill",
  "force-kill",
  "adopt",
  "approve",
  "kick",
  "token-refresh",
  "daemon-replaced",
] as const;
