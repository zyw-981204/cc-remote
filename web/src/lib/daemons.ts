/**
 * 多 daemon 联邦：daemon 列表管理 + 当前选中 daemon store。
 *
 * 数据流：
 *   GET <workerUrl>/daemons -> {daemons: DaemonInfo[]} (30s cache)
 *   + WS daemon-online / daemon-offline 帧增量更新
 *
 * localStorage key: "cc-remote.daemon"（持久化当前选中 daemon name）
 */
import { useCallback, useEffect, useState } from "react";
import { create } from "zustand";
import type { Frame } from "@cc-remote/shared";
import { wsClient, registerDaemonsCurrentGetter } from "./ws";
import { useWsConfig } from "./ws";
import { resolveWorkerUrl } from "./token";

export interface DaemonInfo {
  name: string;
  online: boolean;
  connectedAt?: number;
  lastHeartbeat?: number;
  hasCachedSessions?: boolean;
}

/** 30s in-memory cache（沿用 Phase 0 audit/devices pattern）。 */
const DAEMONS_CACHE_TTL_MS = 30_000;
let _daemonsCache: { at: number; list: DaemonInfo[]; token: string } | null = null;

export function clearDaemonsCache(): void {
  _daemonsCache = null;
}

export async function fetchDaemons(
  workerUrl: string,
  token: string,
  force = false,
): Promise<DaemonInfo[]> {
  if (
    !force &&
    _daemonsCache &&
    _daemonsCache.token === token &&
    Date.now() - _daemonsCache.at < DAEMONS_CACHE_TTL_MS
  ) {
    return _daemonsCache.list;
  }
  const resp = await fetch(workerUrl.replace(/\/$/, "") + "/daemons", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) throw new Error(`daemons fetch failed: ${resp.status}`);
  const json = (await resp.json()) as { daemons: DaemonInfo[] };
  _daemonsCache = { at: Date.now(), list: json.daemons, token };
  return json.daemons;
}

// ---------------------------------------------------------------------------
// Zustand store
// ---------------------------------------------------------------------------

interface DaemonsState {
  daemons: DaemonInfo[];
  currentDaemon: string | null;
  setCurrentDaemon: (name: string | null) => void;
  /** 更新 daemons 列表；如果 currentDaemon 不在 online 列表里则 fallback 到第一个 online。 */
  setDaemons: (list: DaemonInfo[]) => void;
  /** 增量：某 daemon 上线 */
  markOnline: (name: string, at: number) => void;
  /** 增量：某 daemon 下线 */
  markOffline: (name: string, at: number) => void;
}

/**
 * Pick best daemon to display.
 * Prefers the `preferred` name if it exists in the list (regardless of online status).
 * Falls back to first online daemon, then first in list.
 * Never clears localStorage — that's only done by explicit setCurrentDaemon(null).
 */
function pickBestDaemon(list: DaemonInfo[], preferred: string | null): string | null {
  if (preferred && list.some((d) => d.name === preferred)) return preferred;
  const firstOnline = list.find((d) => d.online);
  return firstOnline?.name ?? list[0]?.name ?? null;
}

export const useDaemonsStore = create<DaemonsState>((set, get) => ({
  daemons: [],
  currentDaemon: localStorage.getItem("cc-remote.daemon"),
  setCurrentDaemon: (name) => {
    // Only explicit user action should clear/update localStorage.
    if (name === null) localStorage.removeItem("cc-remote.daemon");
    else localStorage.setItem("cc-remote.daemon", name);
    set({ currentDaemon: name });
  },
  setDaemons: (list) => {
    const prev = get().daemons;
    // Merge: preserve incremental online/offline state from markOnline/markOffline
    // that may have arrived during the fetch. Server list is source of truth for
    // existence; live WS frames are source of truth for current online status.
    const merged = list.map((incoming) => {
      const existing = prev.find((d) => d.name === incoming.name);
      if (!existing) return incoming;
      // If the existing entry was updated more recently by a WS frame (markOnline /
      // markOffline) keep the WS-derived online status — the fetch snapshot may be
      // slightly stale. We detect this by checking whether connectedAt from the WS
      // frame is more recent than whatever the REST snapshot reports.
      const wsMoreRecent =
        existing.connectedAt !== undefined &&
        existing.connectedAt > (incoming.connectedAt ?? 0);
      return wsMoreRecent ? { ...incoming, online: existing.online, connectedAt: existing.connectedAt } : incoming;
    });

    const preferred = get().currentDaemon;
    const next = pickBestDaemon(merged, preferred);
    // Only update localStorage if we're switching to a non-null daemon that
    // differs from what's stored (never clear on setDaemons — use setCurrentDaemon(null) for that).
    if (next !== null && next !== preferred) {
      localStorage.setItem("cc-remote.daemon", next);
    }
    set({ daemons: merged, currentDaemon: next ?? preferred });
  },
  markOnline: (name, at) => {
    set((s) => {
      const existing = s.daemons.find((d) => d.name === name);
      let newList: DaemonInfo[];
      if (existing) {
        newList = s.daemons.map((d) =>
          d.name === name ? { ...d, online: true, connectedAt: at } : d,
        );
      } else {
        newList = [...s.daemons, { name, online: true, connectedAt: at }];
      }
      // Sort: online first, then alphabetical
      newList.sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      const preferred = s.currentDaemon;
      const next = pickBestDaemon(newList, preferred);
      // Only persist if we're switching to a different non-null daemon
      if (next !== null && next !== preferred) {
        localStorage.setItem("cc-remote.daemon", next);
      }
      return { daemons: newList, currentDaemon: next ?? preferred };
    });
  },
  markOffline: (name, _at) => {
    set((s) => {
      const newList = s.daemons.map((d) =>
        d.name === name ? { ...d, online: false } : d,
      );
      // Sort: online first, then alphabetical
      newList.sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      // Prefer to stay on the current daemon even if it went offline (grace period UI
      // will show it as offline). Only switch away if it no longer exists in the list.
      const preferred = s.currentDaemon;
      const stillExists = newList.some((d) => d.name === preferred);
      const next = stillExists ? preferred : pickBestDaemon(newList, null);
      // Only persist if we're switching to a different non-null daemon.
      // Never remove localStorage here — keep persisted name visible as "(offline)".
      if (next !== null && next !== preferred) {
        localStorage.setItem("cc-remote.daemon", next);
      }
      return { daemons: newList, currentDaemon: next ?? preferred };
    });
  },
}));

// ---------------------------------------------------------------------------
// WS subscription — singleton, set up once
// ---------------------------------------------------------------------------

let _wsSubSetUp = false;

function ensureWsSubscription() {
  if (_wsSubSetUp) return;
  _wsSubSetUp = true;

  // Register the current-daemon getter into ws.ts so send() can inject targetDaemon.
  registerDaemonsCurrentGetter(() => useDaemonsStore.getState().currentDaemon);

  wsClient.on((f: Frame) => {
    if (f.t === "daemon-online") {
      useDaemonsStore.getState().markOnline(f.daemonName, f.at);
    }
    if (f.t === "daemon-offline") {
      useDaemonsStore.getState().markOffline(f.daemonName, f.at);
    }
  });
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useDaemons(): {
  daemons: DaemonInfo[];
  current: string | null;
  setCurrent: (name: string) => void;
  loading: boolean;
  error: string | null;
  reload: () => void;
} {
  const token = useWsConfig((s) => s.token);
  const wsUrl = useWsConfig((s) => s.url);
  const { daemons, currentDaemon, setCurrentDaemon, setDaemons } = useDaemonsStore();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  // Subscribe to WS daemon-online/offline frames
  useEffect(() => {
    ensureWsSubscription();
  }, []);

  useEffect(() => {
    if (!token) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const workerUrl = resolveWorkerUrl(wsUrl);
    fetchDaemons(workerUrl, token)
      .then((list) => {
        if (cancelled) return;
        // Sort: online first, then alphabetical
        const sorted = [...list].sort((a, b) => {
          if (a.online !== b.online) return a.online ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        setDaemons(sorted);
        setError(null);
        setLoading(false);
        // Flush any frames that were enqueued while currentDaemon was null.
        const resolvedDaemon = useDaemonsStore.getState().currentDaemon;
        if (resolvedDaemon) {
          wsClient.flushPending(resolvedDaemon);
        }
      })
      .catch((e) => {
        if (cancelled) return;
        setError((e as Error).message);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, wsUrl, tick, setDaemons]);

  const reload = useCallback(() => {
    clearDaemonsCache();
    setTick((n) => n + 1);
  }, []);

  const setCurrent = useCallback(
    (name: string) => {
      setCurrentDaemon(name);
    },
    [setCurrentDaemon],
  );

  return { daemons, current: currentDaemon, setCurrent, loading, error, reload };
}

/** 辅助 hook：单返当前 daemon name，供 ws.ts 非 hook 上下文通过 store.getState() 读取。 */
export function useCurrentDaemonName(): string | null {
  return useDaemonsStore((s) => s.currentDaemon);
}
