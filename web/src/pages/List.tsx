import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { Frame, Session } from "@cc-remote/shared";
import { wsClient } from "../lib/ws";
import { useDaemonsStore } from "../lib/daemons";
import { SpawnForm } from "./SpawnForm";

function ResumeDeadButton({ session }: { session: Session }) {
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const loadingRef = useRef(false);

  const handleResume = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (loadingRef.current) return;
    loadingRef.current = true;
    setState("loading");
    setErrorMsg(null);

    const off = wsClient.on((f: Frame) => {
      if (f.t === "resume-dead-ok" && f.oldSessionId === session.id) {
        off();
        loadingRef.current = false;
        setState("idle");
      } else if (f.t === "resume-dead-fail" && f.sessionId === session.id) {
        off();
        loadingRef.current = false;
        setState("error");
        setErrorMsg(f.reason);
      }
    });

    wsClient.send({ t: "resume-dead", sessionId: session.id });

    // Timeout fallback
    setTimeout(() => {
      off();
      if (loadingRef.current) {
        loadingRef.current = false;
        setState("error");
        setErrorMsg("超时，请重试");
      }
    }, 15_000);
  };

  return (
    <div className="flex items-center gap-2">
      {errorMsg && (
        <span className="max-w-48 truncate text-xs text-red-400" title={errorMsg}>
          {errorMsg}
        </span>
      )}
      <button
        onClick={handleResume}
        disabled={state === "loading"}
        className="shrink-0 rounded border border-zinc-600 px-2 py-1 text-xs text-zinc-300 hover:border-zinc-400 hover:text-zinc-100 disabled:opacity-50"
      >
        {state === "loading" ? "恢复中…" : "恢复"}
      </button>
    </div>
  );
}

const STATUS_DOT: Record<string, string> = {
  running: "bg-emerald-500",
  idle: "bg-zinc-500",
  exited: "bg-zinc-700",
  crashed: "bg-red-500",
  dead: "bg-zinc-600",
};

/**
 * 按 daemonName 分桶的 sessions map。
 * 收到 session-list-result 帧时存入对应 daemon bucket；
 * 只渲染 currentDaemon 对应 bucket 的 sessions。
 *
 * 使用 Map<daemonName, Session[]> 累积，daemon offline 时仍保留缓存（grace 期 UI 灰态）。
 */
function useSessionsByDaemon(): {
  sessions: Session[];
  loading: boolean;
  daemonOnline: boolean | null;
} {
  const currentDaemon = useDaemonsStore((s) => s.currentDaemon);
  const daemons = useDaemonsStore((s) => s.daemons);

  // Map: daemonName -> Session[]
  const bucketRef = useRef<Map<string, Session[]>>(new Map());
  const [, forceRender] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const handler = (f: Frame) => {
      if (f.t === "session-list-result") {
        const name = f.daemonName ?? "__unknown__";
        const deduped = dedupById(f.sessions);
        bucketRef.current.set(name, deduped);
        setLoading(false);
        forceRender((n) => n + 1);
      }
      if (f.t === "exit") {
        // Update status in all buckets (no live state needed — sessionId is self-contained)
        bucketRef.current.forEach((sessions, name) => {
          const updated = sessions.map((s) =>
            s.id === f.sessionId ? { ...s, status: "exited" as const } : s,
          );
          bucketRef.current.set(name, updated);
        });
        forceRender((n) => n + 1);
      }
      if (f.t === "resume-dead-ok") {
        // Remove old dead session and add the new live session
        bucketRef.current.forEach((sessions, name) => {
          const without = sessions.filter((s) => s.id !== f.oldSessionId);
          const others = without.filter((s) => s.id !== f.session.id);
          bucketRef.current.set(name, [...others, f.session]);
        });
        forceRender((n) => n + 1);
      }
      if (f.t === "spawn-ok") {
        // Read live state to avoid stale closure on currentDaemon.
        // f.daemonName is the authoritative source; fall back to live store value.
        if (!f.daemonName) {
          console.warn("[List] spawn-ok missing daemonName — skipping bucket update");
          return;
        }
        const name = f.daemonName;
        const existing = bucketRef.current.get(name) ?? [];
        const others = existing.filter((s) => s.id !== f.session.id);
        bucketRef.current.set(name, [...others, f.session]);
        setLoading(false);
        forceRender((n) => n + 1);
      }
    };
    const off = wsClient.on(handler);
    wsClient.send({ t: "session-list" });
    const poll = window.setInterval(() => {
      // Skip poll if current daemon is offline to avoid noisy DO errors.
      const { currentDaemon: liveDaemon, daemons: liveDaemons } = useDaemonsStore.getState();
      const daemonInfo = liveDaemons.find((d) => d.name === liveDaemon);
      if (daemonInfo && !daemonInfo.online) return;
      wsClient.send({ t: "session-list" });
    }, 5_000);
    return () => {
      off();
      window.clearInterval(poll);
    };
    // Effect has no React deps — uses live store reads inside handlers to avoid stale closures.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sessions = currentDaemon ? (bucketRef.current.get(currentDaemon) ?? []) : [];
  const daemonInfo = daemons.find((d) => d.name === currentDaemon);
  // null = no daemon selected yet; true/false = online status
  const daemonOnline = daemonInfo ? daemonInfo.online : daemons.length === 0 ? null : false;

  return { sessions, loading, daemonOnline };
}

function dedupById<T extends { id: string }>(arr: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of arr) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

export function ListPage() {
  const { sessions, loading, daemonOnline } = useSessionsByDaemon();
  const currentDaemon = useDaemonsStore((s) => s.currentDaemon);

  const isOffline = daemonOnline === false;

  return (
    <div className="mx-auto max-w-3xl px-4 py-4">
      <SpawnForm />
      {isOffline && (
        <div className="mt-3 rounded border border-zinc-700 bg-zinc-900/80 px-3 py-2 text-sm text-zinc-400">
          daemon 离线，等待重连…
          {sessions.length > 0 && (
            <span className="ml-1 text-zinc-500">（显示上次缓存）</span>
          )}
        </div>
      )}
      <ul className="mt-4 divide-y divide-zinc-800 overflow-hidden rounded-lg border border-zinc-800">
        {loading && sessions.length === 0 && (
          <li className="px-4 py-3 text-base text-zinc-500 md:text-sm">加载中…</li>
        )}
        {!loading && sessions.length === 0 && !isOffline && (
          <li className="px-4 py-3 text-base text-zinc-500 md:text-sm">
            还没有会话。用上面表单新建一个。
          </li>
        )}
        {sessions.map((s) => {
          const isDead = s.status === "dead";
          const sessionInfo = (
            <>
              <div className="flex min-w-0 items-center gap-3">
                <span
                  className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${STATUS_DOT[s.status] ?? "bg-zinc-600"}`}
                />
                <span className={`shrink-0 text-xs uppercase tracking-wide ${isDead ? "text-zinc-600" : "text-zinc-500"}`}>
                  {s.cli}
                </span>
                <span className={`truncate text-base md:text-sm ${isDead ? "text-zinc-500" : "text-zinc-100"}`}>
                  {s.alias}
                </span>
                {isDead && (
                  <span className="shrink-0 text-xs text-zinc-600">已退出</span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <span className={`text-xs ${isDead ? "text-zinc-600" : "text-zinc-500"}`}>
                  {formatAgo(s.lastActive)}
                </span>
                {isDead && (s.canResume !== false) && (
                  <ResumeDeadButton session={s} />
                )}
                {isDead && s.canResume === false && s.resumeDisabledReason && (
                  <span className="text-xs text-zinc-600" title={s.resumeDisabledReason}>
                    无法恢复
                  </span>
                )}
              </div>
            </>
          );

          return (
            <li key={s.id}>
              {isDead ? (
                <div
                  className={
                    "flex min-h-14 items-center justify-between gap-3 px-4 py-3 opacity-60" +
                    (isOffline ? " opacity-30" : "")
                  }
                >
                  {sessionInfo}
                </div>
              ) : (
                <Link
                  to={currentDaemon ? `/s/${currentDaemon}/${s.id}` : `/s/${s.id}`}
                  title={s.alias}
                  className={
                    "flex min-h-14 items-center justify-between gap-3 px-4 py-3 active:bg-zinc-900 hover:bg-zinc-900" +
                    (isOffline ? " opacity-50" : "")
                  }
                >
                  {sessionInfo}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** 时间戳显示规则：
 *  - 今天：HH:mm
 *  - 今年：MM-DD HH:mm
 *  - 跨年：YYYY-MM-DD
 *  之前用相对时间「3m / 9m」用户反馈太模糊，看不准具体什么时候 active 的。 */
function formatAgo(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const sameYear = d.getFullYear() === now.getFullYear();
  const pad = (n: number) => String(n).padStart(2, "0");
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (sameDay) return hhmm;
  if (sameYear) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
