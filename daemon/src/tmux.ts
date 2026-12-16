/**
 * tmux 包装层：把每个 cc-remote session 跑在 tmux server 持有的子进程下。
 *
 * 这样 daemon 自己重启（SIGTERM 优雅退出 或 SIGKILL）不会带走 claude/codex 进程，
 * 因为真子进程的 parent 是 tmux server，不是 daemon。daemon 起来后枚举 tmux session
 * 重新 attach 即可恢复。
 *
 * 用 `ccr-<uuid>` 前缀命名（不要用 `cc-`，避免和别人的 tmux session 撞名）。
 *
 * 对外暴露 PtyHandle 接口（和 pty.ts 同形）：让 session.ts 一视同仁，不用 if/else 处理两条路径。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { spawn as ptySpawn } from "node-pty";
import type { ExitReason } from "@cc-remote/shared";
import type { PtyHandle } from "./pty";

/** Base prefix for all cc-remote-managed tmux sessions. */
const TMUX_BASE_PREFIX = "ccr-";

/** 缓存 tmux 可用性探测结果（只查一次）。 */
let tmuxCheckedAvailable: boolean | null = null;

/** 当前进程是否能调到 tmux 二进制。 */
export function tmuxAvailable(): boolean {
  if (tmuxCheckedAvailable !== null) return tmuxCheckedAvailable;
  try {
    const r = spawnSync("tmux", ["-V"], { stdio: "pipe" });
    tmuxCheckedAvailable = r.status === 0;
  } catch {
    tmuxCheckedAvailable = false;
  }
  return tmuxCheckedAvailable!;
}

/**
 * 给定 sessionId 生成 tmux session name。
 *
 * 多 daemon 联邦模式：ccr-<daemonName>-<sid>，防止两台 Mac 共机时撞名。
 * 单 daemon / 未传 name 时退回旧格式 ccr-<sid>（向后兼容）。
 */
export function tmuxNameFor(sessionId: string, daemonName?: string): string {
  // tmux session name 不允许出现 `:` `.`；UUID 自带 `-` 没问题
  if (daemonName) {
    return `${TMUX_BASE_PREFIX}${daemonName}-${sessionId}`;
  }
  return TMUX_BASE_PREFIX + sessionId;
}

/**
 * 从 tmux name 反推 sessionId；不匹配 ccr- 前缀返回 null。
 *
 * 支持两种格式：
 *   - ccr-<sid>               (旧格式 / 单 daemon)
 *   - ccr-<daemonName>-<sid>  (新格式 / 多 daemon 联邦)
 *
 * 由于 daemonName 是 [a-z0-9-]{1,32} 且 sessionId 是 UUID（含 4 个 `-`），
 * 我们通过 UUID 格式（8-4-4-4-12 字符）从末尾反推 sessionId。
 */
export function sessionIdFromTmuxName(name: string): string | null {
  if (!name.startsWith(TMUX_BASE_PREFIX)) return null;
  const rest = name.slice(TMUX_BASE_PREFIX.length);
  // UUID 格式：xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx (36 chars)
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  // 旧格式：ccr-<uuid> → rest is UUID directly
  if (UUID_RE.test(rest)) return rest;
  // 新格式：ccr-<daemonName>-<uuid> → rest is "<daemonName>-<uuid>"
  // UUID is always the last 36 chars
  if (rest.length > 37 && rest[rest.length - 37] === "-") {
    const candidate = rest.slice(rest.length - 36);
    if (UUID_RE.test(candidate)) return candidate;
  }
  return null;
}

export interface TmuxSessionInfo {
  name: string;
  /** tmux session_path（pane 启动 cwd） */
  cwd: string;
  /** tmux 看到的 pane pid（不是真正的 claude/codex pid，是 pane 第一个进程） */
  panePid: number;
}

/** 枚举所有 tmux session（不分前缀；adopt 路径用）。 */
export function listAllTmuxSessions(): TmuxSessionInfo[] {
  if (!tmuxAvailable()) return [];
  let out: string;
  try {
    out = execFileSync(
      "tmux",
      ["list-sessions", "-F", "#{session_name}\t#{session_path}\t#{pane_pid}"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (e) {
    // 没 server 运行就会非零退出，list-sessions 报 "no server running on ..."
    const msg = (e as { stderr?: Buffer }).stderr?.toString() ?? "";
    if (!msg.includes("no server running")) {
      // eslint-disable-next-line no-console
      console.warn("[tmux] list-sessions failed:", msg.trim());
    }
    return [];
  }
  const result: TmuxSessionInfo[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [name, cwd, pidStr] = parts;
    if (!name) continue;
    const pid = Number(pidStr);
    if (!Number.isFinite(pid)) continue;
    result.push({ name, cwd: cwd ?? "", panePid: pid });
  }
  return result;
}

/** 枚举所有 cc-remote 控制的 tmux session（按 ccr- 前缀过滤）。 */
export function listTmuxSessions(): TmuxSessionInfo[] {
  return listAllTmuxSessions().filter((s) => s.name.startsWith(TMUX_BASE_PREFIX));
}

/**
 * 判断一条 ccr-* tmux session 的归属关系，相对调用方 daemon。
 *
 * 多 daemon 联邦下，**严禁** daemon-A 启动时清理 / kill daemon-B 的 tmux session。
 * 本函数把 ts.name 跟 selfDaemonName 比较：
 *
 *   - "self"   : 当前 daemon 自己 spawn 出来的（ccr-<self>-<uuid>）
 *   - "legacy" : 老格式 ccr-<uuid>（Phase 3 之前的 daemon 留下，没有 daemonName 段）；
 *                视为可被任意 daemon 接管（一次性收编，因为已经无法区分原 owner）
 *   - "other"  : 其他 daemon 的 ccr-<other>-<uuid>；本 daemon 绝不动
 *   - "non-ccr": 完全不是 ccr 前缀
 *
 * Legacy 兼容策略：第一台升到 Phase 3 的 daemon 会收编所有 ccr-<uuid>；后续 daemon
 * 看不到（已 rename / store 收纳）。即便多台 daemon 同时升级，竞争 legacy 会 ok：
 * 谁先 attach 谁拿到，store miss 的另一边后续不会 kill（因为 "other" 路径 skip 掉
 * 同样会进入 self / legacy 判定，但失败也是 skip 不是 kill）。
 */
export type TmuxOwnership = "self" | "legacy" | "other" | "non-ccr";

export function tmuxOwnership(
  tmuxName: string,
  selfDaemonName: string | undefined,
): TmuxOwnership {
  if (!tmuxName.startsWith(TMUX_BASE_PREFIX)) return "non-ccr";
  const sid = sessionIdFromTmuxName(tmuxName);
  if (!sid) return "non-ccr"; // ccr-* 但既不是合法 legacy 也不是合法新格式，当外部 tmux
  // legacy 格式：ccr-<uuid>（rest 长度刚好是 36）
  const rest = tmuxName.slice(TMUX_BASE_PREFIX.length);
  if (rest === sid) return "legacy";
  // 新格式：ccr-<daemonName>-<uuid>；提取中间的 daemonName
  // rest = "<daemonName>-<uuid>"，sid 是末尾 36 chars，前面 rest.length - 37 是 daemonName
  const daemonNameInTmux = rest.slice(0, rest.length - 37);
  if (selfDaemonName && daemonNameInTmux === selfDaemonName) return "self";
  return "other";
}

/** 给定 tmux session 是否还存在。 */
export function tmuxHasSession(name: string): boolean {
  if (!tmuxAvailable()) return false;
  const r = spawnSync("tmux", ["has-session", "-t", name], { stdio: "ignore" });
  return r.status === 0;
}

/** tmux server 是否还在运行（用于区分 session 消失 vs server 整个挂了）。 */
export function tmuxServerAlive(): boolean {
  if (!tmuxAvailable()) return false;
  // `tmux info` returns 0 if server is up, non-zero (with "no server running") if not
  const r = spawnSync("tmux", ["info"], { stdio: "pipe" });
  return r.status === 0;
}

/**
 * 查询 pane 退出状态：pane_dead 和 pane_dead_status。
 * 返回 null 表示 session 不存在或查询失败。
 */
function getPaneDeadStatus(tmuxName: string): { paneDead: boolean; exitCode: number } | null {
  try {
    const out = execFileSync(
      "tmux",
      ["display-message", "-t", tmuxName, "-p", "#{pane_dead}\t#{pane_dead_status}"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const parts = out.trim().split("\t");
    if (parts.length < 2) return null;
    const paneDead = parts[0]?.trim() === "1";
    const exitCode = Number(parts[1]?.trim() ?? "0");
    return { paneDead, exitCode: Number.isFinite(exitCode) ? exitCode : 0 };
  } catch {
    return null;
  }
}

/** 真正 kill 一个 tmux session（用户主动结束会话时调）。 */
export function killTmuxSession(name: string): void {
  if (!tmuxAvailable()) return;
  spawnSync("tmux", ["kill-session", "-t", name], { stdio: "ignore" });
}

/** 调 `tmux resize-window` 同步 server 端尺寸（detach 后再 attach 才会按这个尺寸 reflow）。 */
function tmuxResize(name: string, cols: number, rows: number): void {
  spawnSync(
    "tmux",
    ["resize-window", "-t", name, "-x", String(cols), "-y", String(rows)],
    { stdio: "ignore" },
  );
}

export interface TmuxSpawnOptions {
  /** 已分配的 sessionId（生成 tmux name 用） */
  sessionId: string;
  /** 真正要跑的 binary，比如 /usr/local/bin/claude */
  cmd: string;
  args?: string[];
  cwd: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  /** 可选 daemon 名称，用于 ccr-<daemonName>-<sid> 前缀隔离（多 daemon 联邦）。 */
  daemonName?: string;
}

/**
 * 创建一个 tmux 包裹的会话：
 *   1. `tmux new-session -d`：tmux server 持有真子进程
 *   2. 关掉 status bar（避免我们的 xterm 看到底部那条绿色信息栏）
 *   3. `tmux attach-session`（node-pty 起一个新 PTY 跑这个命令）→ 拿到流式 IO 给上层
 *
 * 返回的 PtyHandle 行为：
 *   - kill(): 默认只 detach（不杀 tmux session），传 "REAL_KILL" 才真的 tmux kill-session
 *     （session.ts 里 kill()/shutdown() 各自传不同的 signal 区分语义）
 *   - onExit: tmux session 真的没了才会触发；attach PTY 自己退出（比如 detach）不算 exit
 */
export function spawnInTmux(opts: TmuxSpawnOptions): PtyHandle {
  return attachToTmux({
    tmuxName: tmuxNameFor(opts.sessionId, opts.daemonName),
    createIfMissing: {
      cmd: opts.cmd,
      args: opts.args ?? [],
      cwd: opts.cwd,
      env: opts.env ?? {},
    },
    cols: opts.cols ?? 100,
    rows: opts.rows ?? 30,
    envForAttach: opts.env ?? {},
  });
}

export interface AttachExistingOptions {
  sessionId: string;
  /** 跟 spawn 时一致的 daemonName；不传 = ccr-<sid> 老格式（向后兼容 legacy session） */
  daemonName?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
}

/** 重新 attach 到已经存在的 tmux session（daemon 重启场景，ccr-* 前缀）。
 *  daemonName 必须传跟原 spawn 时一致的值；不传会回退老格式 ccr-<sid> 导致 attach miss。 */
export function attachToExistingTmux(opts: AttachExistingOptions): PtyHandle {
  return attachToTmux({
    tmuxName: tmuxNameFor(opts.sessionId, opts.daemonName),
    cols: opts.cols ?? 100,
    rows: opts.rows ?? 30,
    envForAttach: opts.env ?? {},
  });
}

export interface AttachByNameOptions {
  /** 任意 tmux session 名（不需要 ccr- 前缀）；adopt 路径用 */
  tmuxName: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
}

/** Attach 任意 tmux name（不依赖 ccr- 前缀，adopt + adopt-restore 用）。 */
export function attachToTmuxByName(opts: AttachByNameOptions): PtyHandle {
  return attachToTmux({
    tmuxName: opts.tmuxName,
    cols: opts.cols ?? 100,
    rows: opts.rows ?? 30,
    envForAttach: opts.env ?? {},
  });
}

interface InternalAttachOpts {
  tmuxName: string;
  /** 不存在时按这个创建；存在直接 attach */
  createIfMissing?: {
    cmd: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
  };
  cols: number;
  rows: number;
  envForAttach: Record<string, string>;
}

function attachToTmux(opts: InternalAttachOpts): PtyHandle {
  const name = opts.tmuxName;

  // 步骤 1: 确保 tmux session 存在
  if (opts.createIfMissing) {
    // -A: attach if exists else create；-d: detached（不抢前台）
    // -x/-y: server 端 window size，决定 pane 真实尺寸
    const create = spawnSync(
      "tmux",
      [
        "new-session",
        "-d",
        "-A",
        "-s",
        name,
        "-x",
        String(opts.cols),
        "-y",
        String(opts.rows),
        "-c",
        opts.createIfMissing.cwd,
        opts.createIfMissing.cmd,
        ...opts.createIfMissing.args,
      ],
      {
        env: {
          ...process.env,
          ...opts.createIfMissing.env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (create.status !== 0) {
      const stderr = create.stderr?.toString() ?? "";
      throw new Error(
        `tmux new-session failed (status=${create.status}): ${stderr.trim()}`,
      );
    }
    // 关 status bar（每个 session 单独关，避免遮挡顶/底）
    spawnSync(
      "tmux",
      ["set-option", "-t", name, "status", "off"],
      { stdio: "ignore" },
    );
    // E.2: remain-on-exit on — CLI 退出后 pane 保持，让 pane_dead 检测拿到真实 exit code
    spawnSync(
      "tmux",
      ["set-window-option", "-t", name, "remain-on-exit", "on"],
      { stdio: "ignore" },
    );
  } else {
    if (!tmuxHasSession(name)) {
      throw new Error(`tmux session not found: ${name}`);
    }
    // 重启 reattach 时也确保 status bar 是关的
    spawnSync(
      "tmux",
      ["set-option", "-t", name, "status", "off"],
      { stdio: "ignore" },
    );
  }

  // 步骤 2: 起一个 node-pty 跑 `tmux attach-session -t name`，拿到 PTY 流
  // 注意：attach 进程的 stdin/stdout 就是 tmux client 协议帧，但因为 tmux 同时把
  // pane 内容渲染到 attach 端的 terminal，对 xterm.js 来说看到的就是正常 ANSI 流。
  const child = ptySpawn(
    "tmux",
    ["attach-session", "-t", name],
    {
      name: "xterm-256color",
      cols: opts.cols,
      rows: opts.rows,
      cwd: process.cwd(),
      env: {
        ...(Object.fromEntries(
          Object.entries(process.env).filter(([, v]) => typeof v === "string"),
        ) as Record<string, string>),
        ...opts.envForAttach,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        LANG: process.env.LANG ?? "en_US.UTF-8",
      },
    },
  );

  // pane 真正退出的检测：单纯靠 attach 子进程 exit 不准（detach 也会 exit）
  // 用一个低频轮询 + 多维分类（E.1）判定真死活和退出原因。
  let realExited = false;
  let realExitCode = 0;
  let intentionalKill = false; // set by kill("TMUX_REAL_KILL") before killing
  const exitListeners = new Set<(code: number, sig: number | undefined) => void>();
  const exitReasonListeners = new Set<(reason: ExitReason) => void>();

  const fireExitWithReason = (reason: ExitReason) => {
    if (realExited) return;
    realExited = true;
    realExitCode = reason.kind === "cli-exit" ? reason.code : 0;
    for (const cb of exitReasonListeners) cb(reason);
    for (const cb of exitListeners) cb(realExitCode, undefined);
  };

  const classifyAndFireExit = () => {
    if (realExited) return;
    // 1. tmux server dead?
    if (!tmuxServerAlive()) {
      clearInterval(livenessTimer);
      fireExitWithReason({ kind: "tmux-server-dead" });
      return;
    }
    // 2. session still exists?
    if (!tmuxHasSession(name)) {
      clearInterval(livenessTimer);
      fireExitWithReason({ kind: "tmux-killed", intentional: intentionalKill });
      return;
    }
    // 3. session exists — check pane_dead (remain-on-exit mode)
    const pane = getPaneDeadStatus(name);
    if (!pane) return; // query failed, try again next tick
    if (pane.paneDead) {
      clearInterval(livenessTimer);
      // CLI exited normally; clean up the remain-on-exit pane
      killTmuxSession(name);
      fireExitWithReason({ kind: "cli-exit", code: pane.exitCode });
    }
    // pane not dead yet → still running
  };

  const livenessTimer: NodeJS.Timeout = setInterval(() => {
    if (realExited) {
      clearInterval(livenessTimer);
      return;
    }
    classifyAndFireExit();
  }, 1500);

  // attach 进程自己 exit：可能是 detach（tmux session 还活着）或者 tmux session 真没了
  // 立刻跑一次分类，缩短检测延迟
  child.onExit(() => {
    classifyAndFireExit();
  });

  return {
    pid: child.pid,
    write(data) {
      if (realExited) return;
      try {
        if (typeof data === "string") child.write(data);
        else child.write(Buffer.from(data).toString("utf8"));
      } catch {
        // attach 死了
      }
    },
    resize(cols, rows) {
      try {
        child.resize(cols, rows);
      } catch {
        // ignore
      }
      // 同步 tmux server 端尺寸
      tmuxResize(name, cols, rows);
    },
    kill(signal) {
      // signal === "TMUX_REAL_KILL" 表示用户真要结束会话 → tmux kill-session
      // 其他（默认 SIGHUP / SIGKILL）都视为 detach：只关 attach 进程，保留 tmux session
      if (signal === "TMUX_REAL_KILL") {
        intentionalKill = true;
        killTmuxSession(name);
        // tmux session 死了后 child 会自然退出，livenessTimer 也会感知到
      }
      // 关 attach client（不杀 tmux server）
      try {
        child.kill("SIGHUP");
      } catch {
        // already dead
      }
    },
    onData(cb) {
      const dispose = child.onData(cb);
      return () => dispose.dispose();
    },
    onExit(cb) {
      exitListeners.add(cb);
      if (realExited) {
        queueMicrotask(() => cb(realExitCode, undefined));
      }
      return () => {
        exitListeners.delete(cb);
      };
    },
    onExitReason(cb) {
      exitReasonListeners.add(cb);
      if (realExited) {
        // Best-effort reconstruct reason from exit code (tmux path)
        const reason: ExitReason = { kind: "unknown" };
        queueMicrotask(() => cb(reason));
      }
      return () => exitReasonListeners.delete(cb);
    },
  };
}
