import { useEffect, useState } from "react";
import type { Frame } from "@cc-remote/shared";
import { type Session } from "@cc-remote/shared";
import { wsClient } from "./ws";

/** 列表数据来自 daemon 的 session-list-result，本地缓存最近一份。 */
export function useSessions(): { sessions: Session[]; loading: boolean } {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const handler = (f: Frame) => {
      if (f.t === "session-list-result") {
        // 防御性 dedupe by id：理论上 daemon 用 Map 不会重复，但 spawn-ok 的
        // 异步 broadcast 跟下次 session-list-result 之间有竞态窗口，bridge 重连
        // 时 DO 可能多 broadcast 一次 ⇒ 用户看到同 ID 重复多条
        setSessions(dedupById(f.sessions));
        setLoading(false);
      }
      if (f.t === "exit") {
        setSessions((prev) =>
          prev.map((s) => (s.id === f.sessionId ? { ...s, status: "exited" } : s)),
        );
      }
      if (f.t === "spawn-ok") {
        setSessions((prev) => {
          // 同 ID 直接替换；不存在则追加。避免 spawn-ok 被 broadcast 多次时 dup
          const others = prev.filter((s) => s.id !== f.session.id);
          return [...others, f.session];
        });
      }
    };
    const off = wsClient.on(handler);
    wsClient.send({ t: "session-list" });
    const poll = window.setInterval(() => wsClient.send({ t: "session-list" }), 5_000);
    return () => {
      off();
      window.clearInterval(poll);
    };
  }, []);

  return { sessions, loading };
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
