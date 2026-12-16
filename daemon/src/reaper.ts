/**
 * 孤儿进程 reaper：daemon 启动时清理属于自己但不在 store 里的漏网 tmux attach-helper。
 *
 * 严格规则（P0 事故后收缩）：
 *   - 只处理 argv 含 "tmux attach-session -t ccr-<daemonName>-<uuid>" 的进程
 *   - 确认 ownership === "self" 且 uuid 不在 store 里，才杀
 *   - ownership === "legacy" / "other" / "non-ccr" 全部 skip
 *   - 绝不碰 tsx / node / spawn-helper 等主进程（由 preflight EADDRINUSE 处理）
 */
import { execFileSync, spawnSync } from "node:child_process";
import { tmuxOwnership } from "./tmux";
import type { SessionStore } from "./session-store";

function warn(msg: string, extra?: Record<string, unknown>) {
  // eslint-disable-next-line no-console
  console.warn(JSON.stringify({ level: "warn", msg, ...extra, ts: new Date().toISOString() }));
}

function log(msg: string, extra?: Record<string, unknown>) {
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ level: "info", msg, ...extra, ts: new Date().toISOString() }));
}

interface PsEntry {
  pid: number;
  command: string;
}

function listTmuxAttachHelpers(): PsEntry[] {
  try {
    const out = execFileSync(
      "ps",
      ["-ax", "-o", "pid=,command="],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const result: PsEntry[] = [];
    for (const line of out.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const spaceIdx = trimmed.indexOf(" ");
      if (spaceIdx < 0) continue;
      const pid = Number(trimmed.slice(0, spaceIdx));
      if (!Number.isFinite(pid) || pid <= 0) continue;
      const command = trimmed.slice(spaceIdx + 1);
      // Only care about tmux attach-session targeting a ccr-* session
      if (!command.includes("tmux") || !command.includes("attach") || !command.includes("ccr-")) continue;
      if (pid === process.pid) continue;
      result.push({ pid, command });
    }
    return result;
  } catch {
    return [];
  }
}

function extractTmuxSessionName(command: string): string | null {
  const m = command.match(/tmux\s+attach(?:-session)?\s+.*-t\s+(\S+)/);
  return m?.[1] ?? null;
}

export function reapOrphanProcesses(daemonName: string, store: SessionStore): void {
  const entries = listTmuxAttachHelpers();
  if (entries.length === 0) {
    log("reaper: no tmux attach helpers found, nothing to reap");
    return;
  }

  const storedIds = new Set(store.list().map((s) => s.id));

  for (const { pid, command } of entries) {
    const tmuxName = extractTmuxSessionName(command);
    if (!tmuxName) continue;

    const ownership = tmuxOwnership(tmuxName, daemonName);
    if (ownership !== "self") {
      // legacy / other / non-ccr — never touch
      continue;
    }

    // Extract session UUID from ccr-<daemonName>-<uuid> pattern
    // tmuxNameFor format: ccr-<daemonName>-<id>
    const prefix = `ccr-${daemonName}-`;
    const sessionId = tmuxName.startsWith(prefix) ? tmuxName.slice(prefix.length) : null;
    if (!sessionId) continue;

    // Only kill if this session is NOT in our store (truly orphaned attach helper)
    if (storedIds.has(sessionId)) continue;

    warn("reaper: killing orphan tmux attach helper (self-owned, not in store)", { pid, tmuxName });
    try {
      spawnSync("kill", ["-9", String(pid)], { stdio: "ignore" });
    } catch {
      // ignore
    }
  }

  log("reaper: orphan scan complete");
}
