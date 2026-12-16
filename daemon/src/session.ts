/**
 * SessionManager: 管理所有 cc-remote 启动的 claude/codex 会话。
 *
 * 每个 session 持有：
 *   - PtyHandle（tmux 包裹版 或 直接 node-pty fallback）
 *   - meta (Session 数据结构)
 *   - 订阅者集合（local WS server 或 cloud bridge 注册进来）
 *   - 一个简单的 in-memory ring buffer（最近 N KB 输出），用于新订阅者 attach 时回放
 *
 * 持久化：spawn 时把 {id, cli, cwd, alias, createdAt, tmuxName} 写到
 * ~/.cc-remote/sessions.json；daemon 重启在 restoreFromTmux() 里读出来 + 重新 attach。
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import type { CliKind, ExitReason, Session, SpawnOptions } from "@cc-remote/shared";
import { spawnPty, type PtyHandle } from "./pty";
import {
  attachToExistingTmux,
  attachToTmuxByName,
  killTmuxSession,
  listAllTmuxSessions,
  sessionIdFromTmuxName,
  spawnInTmux,
  tmuxAvailable,
  tmuxHasSession,
  tmuxNameFor,
  tmuxOwnership,
} from "./tmux";
import { SessionStore, type StoredSessionMeta } from "./session-store";
import { isCwdAllowed, type Config } from "./config";

export type DataListener = (b64: string) => void;
export type ExitListener = (code: number, reason?: ExitReason) => void;

const RING_BUFFER_BYTES = 100 * 1024; // 100 KB per session, attach 时回放

const HOME = homedir();

/**
 * D.2: 启发式抓取 claude/codex 自己的 jsonl session id。
 *
 * claude: ~/.claude/projects/<cwd-escaped>/*.jsonl，按 mtime 找最新且 cwd 校验通过的
 * codex:  ~/.codex/sessions/<YYYY>/*.jsonl (类似策略)
 *
 * 返回 null = 抓不到（不阻塞 spawn）。
 */
function sniffCliSessionId(
  cli: "claude" | "codex",
  cwd: string,
  spawnedAt: number,
): string | null {
  try {
    if (cli === "claude") {
      // ~/.claude/projects/<cwd-escaped>/
      const escaped = cwd.replace(/\//g, "-");
      const dir = join(HOME, ".claude", "projects", escaped);
      if (!existsSync(dir)) return null;
      const files = readdirSync(dir)
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => {
          const full = join(dir, f);
          try {
            return { id: f.slice(0, -6), full, mtime: statSync(full).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((x): x is { id: string; full: string; mtime: number } => x !== null)
        // only files modified after (or at) spawn time
        .filter((x) => x.mtime >= spawnedAt - 2000)
        .sort((a, b) => b.mtime - a.mtime);

      // validate cwd from first line of candidates
      const candidates: string[] = [];
      for (const f of files) {
        try {
          const firstLine = readFileSync(f.full, "utf8").split("\n")[0];
          if (!firstLine) continue;
          const obj = JSON.parse(firstLine) as Record<string, unknown>;
          // sessionId field must match filename
          if (obj.sessionId === f.id) candidates.push(f.id);
        } catch {
          // skip
        }
      }
      if (candidates.length === 1) return candidates[0]!;
      if (candidates.length > 1) {
        // eslint-disable-next-line no-console
        console.warn(JSON.stringify({ level: "warn", msg: "sniffCliSessionId: ambiguous candidates, skipping", count: candidates.length, cwd, ts: new Date().toISOString() }));
      }
      return null;
    } else {
      // codex: ~/.codex/sessions/<year>/*.jsonl — same mtime heuristic
      const year = new Date().getFullYear().toString();
      const dir = join(HOME, ".codex", "sessions", year);
      if (!existsSync(dir)) return null;
      const files = readdirSync(dir)
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => {
          const full = join(dir, f);
          try { return { id: f.slice(0, -6), full, mtime: statSync(full).mtimeMs }; } catch { return null; }
        })
        .filter((x): x is { id: string; full: string; mtime: number } => x !== null)
        .filter((x) => x.mtime >= spawnedAt - 2000)
        .sort((a, b) => b.mtime - a.mtime);
      if (files.length === 1) return files[0]!.id;
      return null;
    }
  } catch {
    return null;
  }
}

interface SessionRecord {
  meta: Session;
  pty: PtyHandle;
  /** 是否走 tmux 包装路径（用于 kill / shutdown 时区分行为） */
  tmuxBacked: boolean;
  /** 'spawn' = ccr-* 我们起的；'adopt' = 接管的外部 tmux session */
  origin: "spawn" | "adopt";
  /** tmux session name（spawn 是 ccr-<id>，adopt 是原始名）。fallback 路径为 undefined */
  tmuxName?: string;
  /** 用户主动 kill（通过 kill() / forceTmuxKill()）时设为 true，onExit 据此决定 remove vs dead */
  intentionalKill: boolean;
  buffer: { size: number; b64: string }[];
  bufferBytes: number;
  dataListeners: Set<DataListener>;
  exitListeners: Set<ExitListener>;
  disposeData: () => void;
  disposeExit: () => void;
}

export interface SpawnRequest {
  cli: "claude" | "codex";
  cwd: string;
  alias?: string;
  cols?: number;
  rows?: number;
  /**
   * 可选：从历史 jsonl resume 而非新开会话。
   *
   * - claude:  --resume <id>，mode=fork 时再加 --fork-session
   * - codex :  `codex fork <id>` (mode=fork) 或 `codex resume <id>` (mode=in-place)
   *            **不要用 `codex exec resume`** —— 那是非交互 batch 路径，无法在 tmux/xterm
   *            里继续聊（spec § 3 B 决策 #2）。
   */
  resumeFrom?: {
    cli: "claude" | "codex";
    sessionId: string;
    mode: "fork" | "in-place";
  };
  /**
   * 可选：会话初始化选项（permission mode / model / sandbox 等）。
   * 不传或字段为空 = 用 CLI 自己的默认行为（与旧行为一致）。
   */
  options?: SpawnOptions;
}

export class SessionManager {
  private sessions = new Map<string, SessionRecord>();
  private store: SessionStore;
  /** 是否启用 tmux 持久化路径（首次构造时探测一次）。 */
  private readonly useTmux: boolean;
  /** 当前 daemon 标识（多 daemon 联邦用于 tmux 前缀隔离和 sessions.json 过滤）。 */
  private readonly daemonName: string | undefined;

  constructor(private cfg: Config, daemonName?: string) {
    this.daemonName = daemonName;
    this.store = new SessionStore(cfg.configDir, daemonName);
    this.useTmux = tmuxAvailable();
    if (!this.useTmux) {
      // eslint-disable-next-line no-console
      console.warn(
        JSON.stringify({
          level: "warn",
          msg: "tmux not found, sessions won't survive daemon restart",
          ts: new Date().toISOString(),
        }),
      );
    }
  }

  /** daemon 启动时调：枚举 tmux 现存 session 重建内存 map（含 adopt 过的）。 */
  restoreFromTmux(): void {
    // P1 fix (Phase 11.1): store load 失败时 items 为空，所有 self ccr-* tmux session 都会被
    // 当孤儿 killTmuxSession → 实时活会话全部自杀。损坏时跳过 destructive cleanup。
    if (this.store.hasLoadFailed()) {
      // eslint-disable-next-line no-console
      console.warn(
        JSON.stringify({
          level: "warn",
          msg: "restoreFromTmux: sessions.json was corrupt, skipping destructive tmux cleanup to protect live sessions",
          ts: new Date().toISOString(),
        }),
      );
      return;
    }
    if (!this.useTmux) {
      // 没 tmux，所有存量条目标 dead（不能 restore，也不清掉）
      for (const stored of this.store.list()) {
        if (stored.status === "dead") continue;
        this.store.upsert({ ...stored, status: "dead", lastExitReason: { kind: "unknown", detail: "no-tmux" }, lastExitAt: Date.now() });
      }
      return;
    }
    const tmuxSessions = listAllTmuxSessions();
    // 建一张 name → stored 索引（仅 adopt 条目按 tmuxName 反查）
    const adoptByName = new Map<string, StoredSessionMeta>();
    for (const stored of this.store.list()) {
      if (stored.origin === "adopt" && stored.tmuxName) {
        adoptByName.set(stored.tmuxName, stored);
      }
    }
    const restoredIds = new Set<string>();
    for (const ts of tmuxSessions) {
      // 情形 1：adopt 过的（任意 name）
      const adopted = adoptByName.get(ts.name);
      if (adopted) {
        try {
          const pty = attachToTmuxByName({ tmuxName: ts.name });
          const now = Date.now();
          const meta: Session = {
            id: adopted.id,
            cli: adopted.cli,
            cwd: adopted.cwd,
            alias: adopted.alias,
            status: "running",
            pid: ts.panePid,
            createdAt: adopted.createdAt,
            lastActive: now,
          };
          this.installRecord(meta, pty, /* tmuxBacked */ true, "adopt", ts.name);
          restoredIds.add(adopted.id);
          // eslint-disable-next-line no-console
          console.log(
            JSON.stringify({
              level: "info",
              msg: "restored adopted tmux session",
              sessionId: adopted.id,
              tmuxName: ts.name,
              alias: adopted.alias,
              cli: adopted.cli,
              ts: new Date().toISOString(),
            }),
          );
        } catch (e) {
          // eslint-disable-next-line no-console
          console.warn(
            `[restore] adopt-attach ${ts.name} failed: ${(e as Error).message}`,
          );
        }
        continue;
      }

      // 情形 2：ccr-* 前缀，spawn 出来的
      const sid = sessionIdFromTmuxName(ts.name);
      if (!sid) {
        // 既不是 adopt 过的也不是合法 ccr- 前缀 → 外部 tmux，跳过（不要动）
        continue;
      }

      // 多 daemon 联邦核心约束：cleanup 决定必须基于「前缀归属」+「store miss」两个条件。
      // 仅当一条 ccr-* tmux session 属于自己的 daemonName prefix（或 legacy 无 prefix
      // 的兜底场景）才考虑 kill；其他 daemon 的 ccr-<other>-<sid> 绝对不动 —— 否则
      // daemon-B 启动会瞬间杀光 daemon-A 在跑的 session。
      const ownership = tmuxOwnership(ts.name, this.daemonName);
      if (ownership === "other") {
        // 别的 daemon 的 session，完全跳过（不 attach 不 kill）
        continue;
      }
      // ownership === "self" 或 "legacy"：本 daemon 可以接管；其他都不会走到这里
      // ("non-ccr" 在上面 sid===null 时已 continue)

      const stored = this.store.get(sid);
      if (!stored) {
        // 只有「属于自己 prefix」的 ccr session 才会走到这里 —— store miss 表示
        // 上次本 daemon 没来得及写 store，安全起见 kill 掉（避免悬挂会话占内存）。
        // legacy 格式（ccr-<sid>）也走这条路径：第一个升级到 Phase 3 的 daemon 收编
        // 自己 store 里有记录的，没记录的 legacy session 视为孤儿 kill。
        // eslint-disable-next-line no-console
        console.warn(
          `[restore] unknown ccr tmux session ${ts.name} (ownership=${ownership}, no store entry), killing it`,
        );
        killTmuxSession(ts.name);
        continue;
      }
      try {
        // 关键：必须传 daemonName，否则 tmuxNameFor 回退老格式 ccr-<sid> attach 失败
        // 同一 daemon 跑过的老 session（legacy 无 daemonName）：尝试新格式 fail 时再 fallback 老格式
        let pty;
        try {
          pty = attachToExistingTmux({ sessionId: sid, daemonName: this.daemonName });
        } catch (newFmtErr) {
          // legacy session 兜底：tmux 里的名字可能是 ccr-<sid>（旧 daemon 创建的）
          if (this.daemonName) {
            // eslint-disable-next-line no-console
            console.warn(
              `[restore] new-format attach failed for ${sid}, trying legacy ccr-<sid>: ${(newFmtErr as Error).message}`,
            );
            pty = attachToExistingTmux({ sessionId: sid });
          } else {
            throw newFmtErr;
          }
        }
        const now = Date.now();
        const meta: Session = {
          id: stored.id,
          cli: stored.cli,
          cwd: stored.cwd,
          alias: stored.alias,
          status: "running",
          pid: ts.panePid,
          createdAt: stored.createdAt,
          lastActive: now,
        };
        this.installRecord(meta, pty, /* tmuxBacked */ true, "spawn", ts.name);
        restoredIds.add(sid);
        // eslint-disable-next-line no-console
        console.log(
          JSON.stringify({
            level: "info",
            msg: "restored tmux session",
            sessionId: sid,
            alias: stored.alias,
            cli: stored.cli,
            ts: new Date().toISOString(),
          }),
        );
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn(
          `[restore] attach ${ts.name} failed: ${(e as Error).message}`,
        );
      }
    }
    // C.3: store 里 tmux 找不到的条目标 dead（不删），保留 dead 占位让 UI 可见
    const allStored = this.store.list();
    for (const stored of allStored) {
      if (restoredIds.has(stored.id)) continue;
      if (stored.status === "dead") continue; // 已经是 dead，不重复标
      // eslint-disable-next-line no-console
      console.log(
        JSON.stringify({
          level: "info",
          msg: "restoreFromTmux: tmux session not found, marking dead",
          sessionId: stored.id,
          alias: stored.alias,
          ts: new Date().toISOString(),
        }),
      );
      this.store.upsert({
        ...stored,
        status: "dead",
        lastExitReason: { kind: "unknown", detail: "tmux session missing on restore" },
        lastExitAt: Date.now(),
      });
    }
  }

  /** 列所有 tmux 候选 + 标记是否已被 cc-remote 管理。CLI tmux-ls 用。 */
  listTmuxCandidates(): { name: string; cwd: string; panePid: number; managed: boolean }[] {
    if (!this.useTmux) return [];
    const all = listAllTmuxSessions();
    // adopted set: store 中所有 origin='adopt' 的 tmuxName
    const adoptedNames = new Set<string>();
    for (const s of this.store.list()) {
      if (s.origin === "adopt" && s.tmuxName) adoptedNames.add(s.tmuxName);
    }
    return all.map((ts) => ({
      name: ts.name,
      cwd: ts.cwd,
      panePid: ts.panePid,
      managed: ts.name.startsWith("ccr-") || adoptedNames.has(ts.name),
    }));
  }

  /** 接管一个外部 tmux session。 */
  adoptTmux(req: {
    tmuxName: string;
    cli: CliKind;
    alias?: string;
  }): { ok: true; session: Session } | { ok: false; reason: string } {
    if (!this.useTmux) {
      return { ok: false, reason: "tmux not available" };
    }
    const name = req.tmuxName.trim();
    if (!name) return { ok: false, reason: "tmuxName required" };
    if (!tmuxHasSession(name)) {
      return { ok: false, reason: `tmux session not found: ${name}` };
    }
    // 防重 adopt：扫 store + 内存 record，看 tmuxName 是否已被管理
    for (const s of this.store.list()) {
      if (s.origin === "adopt" && s.tmuxName === name) {
        return { ok: false, reason: `already adopted as ${s.id}` };
      }
    }
    for (const r of this.sessions.values()) {
      if (r.tmuxName === name) {
        return { ok: false, reason: `already managed as ${r.meta.id}` };
      }
    }
    if (name.startsWith("ccr-")) {
      return {
        ok: false,
        reason: "ccr- prefix is reserved for cc-remote spawn; use a different name",
      };
    }

    const id = randomUUID();
    let pty: PtyHandle;
    let cwd = "";
    let panePid = 0;
    // 拿一下当前的 panePid / cwd（用于 meta 填充）
    for (const ts of listAllTmuxSessions()) {
      if (ts.name === name) {
        cwd = ts.cwd;
        panePid = ts.panePid;
        break;
      }
    }
    try {
      pty = attachToTmuxByName({ tmuxName: name });
    } catch (e) {
      return { ok: false, reason: `attach failed: ${(e as Error).message}` };
    }
    const now = Date.now();
    const alias = req.alias ?? name;
    const meta: Session = {
      id,
      cli: req.cli,
      cwd: cwd || process.env.HOME || "",
      alias,
      status: "running",
      pid: panePid || pty.pid,
      createdAt: now,
      lastActive: now,
    };
    this.installRecord(meta, pty, /* tmuxBacked */ true, "adopt", name);
    const stored: StoredSessionMeta = {
      id,
      cli: req.cli,
      cwd: meta.cwd,
      alias,
      createdAt: now,
      tmuxName: name,
      origin: "adopt",
      daemonName: this.daemonName,
    };
    this.store.upsert(stored);
    return { ok: true, session: meta };
  }

  list(): Session[] {
    const live = Array.from(this.sessions.values()).map((r) => r.meta);
    const liveIds = new Set(live.map((s) => s.id));
    // Merge dead entries from store that are not in live map
    const dead: Session[] = this.store.list()
      .filter((stored) => stored.status === "dead" && !liveIds.has(stored.id))
      .map((stored) => {
        const isAdopt = stored.origin === "adopt";
        const hasCliId = !!stored.cliSessionId;
        const canResume = !isAdopt && hasCliId;
        const resumeDisabledReason = isAdopt
          ? "已断开（接管的外部 tmux session）"
          : !hasCliId
          ? "无 cliSessionId 记录，需手动到历史里找"
          : undefined;
        return {
          id: stored.id,
          cli: stored.cli,
          cwd: stored.cwd,
          alias: stored.alias,
          status: "dead" as const,
          pid: 0,
          createdAt: stored.createdAt,
          lastActive: stored.lastExitAt ?? stored.createdAt,
          lastExitAt: stored.lastExitAt,
          lastExitReason: stored.lastExitReason,
          canResume,
          resumeDisabledReason,
        };
      });
    return [...live, ...dead];
  }

  get(id: string): SessionRecord | undefined {
    return this.sessions.get(id);
  }

  /**
   * 返回 daemon spawn 时抓到的 claude/codex 精确 jsonl id（存在 sessions.json）。
   * Live-chat-tail / preview 等需要精确定位 jsonl 时用，避免 mtime-newest 启发挑错文件。
   * adopt 接管的 session 或 sniff 失败时返回 undefined。
   */
  getCliSessionId(id: string): string | undefined {
    return this.store.get(id)?.cliSessionId;
  }

  spawn(req: SpawnRequest): { ok: true; session: Session } | { ok: false; reason: string } {
    if (!isCwdAllowed(this.cfg, req.cwd)) {
      return { ok: false, reason: `cwd not in allowed_dirs: ${req.cwd}` };
    }
    // resumeFrom 一致性：cli 必须匹配（避免误用 claude id 跑 codex CLI）
    if (req.resumeFrom && req.resumeFrom.cli !== req.cli) {
      return {
        ok: false,
        reason: `resumeFrom.cli (${req.resumeFrom.cli}) must match cli (${req.cli})`,
      };
    }
    // resume 去重：同一 jsonl 已有活会话就复用，避免列表里出现多个「同一对话的分身」。
    // 复用条件：origin='spawn'（不是 adopt）+ status='running' + alias 含 resume-<cli>-<前 8 位>
    //   （我们 spawn 时拼的 alias 模式，是反查 resumeFrom 的最便宜途径）
    if (req.resumeFrom) {
      const wantAlias = `resume-${req.resumeFrom.cli}-${req.resumeFrom.sessionId.slice(0, 8)}`;
      for (const r of this.sessions.values()) {
        if (
          r.origin === "spawn" &&
          r.meta.status === "running" &&
          r.meta.cli === req.resumeFrom.cli &&
          r.meta.alias === wantAlias
        ) {
          return { ok: true, session: r.meta };
        }
      }
    }
    const cmd =
      req.cli === "claude" ? this.cfg.claudeBinary : this.cfg.codexBinary;
    const args = buildSpawnArgs(req);
    const id = randomUUID();
    let pty: PtyHandle;
    let tmuxBacked = false;
    try {
      if (this.useTmux) {
        pty = spawnInTmux({
          sessionId: id,
          cmd,
          args,
          cwd: req.cwd,
          cols: req.cols,
          rows: req.rows,
          daemonName: this.daemonName,
        });
        tmuxBacked = true;
      } else {
        pty = spawnPty({
          cmd,
          args,
          cwd: req.cwd,
          cols: req.cols,
          rows: req.rows,
        });
      }
    } catch (e) {
      return { ok: false, reason: `spawn failed: ${(e as Error).message}` };
    }
    const now = Date.now();
    const alias =
      req.alias ??
      (req.resumeFrom
        ? `resume-${req.resumeFrom.cli}-${req.resumeFrom.sessionId.slice(0, 8)}`
        : basename(req.cwd) || req.cli);
    const meta: Session = {
      id,
      cli: req.cli,
      cwd: req.cwd,
      alias,
      status: "running",
      pid: pty.pid,
      createdAt: now,
      lastActive: now,
    };
    const tmuxName = tmuxBacked ? tmuxNameFor(id, this.daemonName) : undefined;
    this.installRecord(meta, pty, tmuxBacked, "spawn", tmuxName);

    // 持久化（必须在这一刻写，daemon 后续 SIGKILL 也能恢复）
    const stored: StoredSessionMeta = {
      id,
      cli: req.cli,
      cwd: req.cwd,
      alias,
      createdAt: now,
      tmuxName,
      origin: "spawn",
      daemonName: this.daemonName,
    };
    this.store.upsert(stored);

    // D.2: best-effort capture cliSessionId 5s after spawn
    // resumeFrom 场景直接用已知 sessionId
    if (req.resumeFrom) {
      this.store.upsert({ ...stored, cliSessionId: req.resumeFrom.sessionId });
    } else {
      const spawnedAt = now;
      setTimeout(() => {
        const cliSessionId = sniffCliSessionId(req.cli, req.cwd, spawnedAt);
        if (cliSessionId) {
          const current = this.store.get(id);
          if (current) {
            this.store.upsert({ ...current, cliSessionId });
            // eslint-disable-next-line no-console
            console.log(JSON.stringify({ level: "info", msg: "captured cliSessionId", sessionId: id, cliSessionId, ts: new Date().toISOString() }));
          }
        } else {
          // eslint-disable-next-line no-console
          console.warn(JSON.stringify({ level: "warn", msg: "sniffCliSessionId: not found", sessionId: id, cli: req.cli, cwd: req.cwd, ts: new Date().toISOString() }));
        }
      }, 5000);
    }

    return { ok: true, session: meta };
  }

  /** 装配 SessionRecord 并 wire onData/onExit。spawn() / restore() / adopt() 共用。 */
  private installRecord(
    meta: Session,
    pty: PtyHandle,
    tmuxBacked: boolean,
    origin: "spawn" | "adopt",
    tmuxName: string | undefined,
  ): void {
    const record: SessionRecord = {
      meta,
      pty,
      tmuxBacked,
      origin,
      tmuxName,
      intentionalKill: false,
      buffer: [],
      bufferBytes: 0,
      dataListeners: new Set(),
      exitListeners: new Set(),
      disposeData: () => {},
      disposeExit: () => {},
    };
    record.disposeData = pty.onData((data) => {
      // node-pty 默认 utf8 string，正确编码成 UTF-8 字节再 base64
      const b64 = Buffer.from(data, "utf8").toString("base64");
      this.appendBuffer(record, b64);
      record.meta.lastActive = Date.now();
      for (const l of record.dataListeners) l(b64);
    });

    // E.3: capture structured exit reason before onExit fires
    let capturedReason: ExitReason | undefined;
    const disposeExitReason = pty.onExitReason((reason) => {
      capturedReason = reason;
    });

    record.disposeExit = (() => {
      const disposeOnExit = pty.onExit((code) => {
        if (record.intentionalKill) {
          // 用户主动 kill → exited 状态，store 移除（不留 dead 占位）
          record.meta.status = "exited";
          for (const l of record.exitListeners) l(code, capturedReason);
          this.store.remove(meta.id);
        } else {
          // 意外退出 → live meta 直接标 dead，UI 立即看到 resume 按钮（不等 60s cleanup）
          const now = Date.now();
          record.meta.status = "dead";
          record.meta.lastExitReason = capturedReason;
          record.meta.lastExitAt = now;
          for (const l of record.exitListeners) l(code, capturedReason);
          const stored = this.store.get(meta.id);
          if (stored) {
            // Populate canResume on live meta so list() returns correct value during 60s window
            const isAdopt = stored.origin === "adopt";
            const hasCliId = !!stored.cliSessionId;
            record.meta.canResume = !isAdopt && hasCliId;
            record.meta.resumeDisabledReason = isAdopt
              ? "已断开（接管的外部 tmux session）"
              : !hasCliId
              ? "无 cliSessionId 记录，需手动到历史里找"
              : undefined;
            this.store.upsert({
              ...stored,
              status: "dead",
              lastExitAt: now,
              lastExitReason: capturedReason ?? stored.lastExitReason,
            });
          }
        }
        // 保留 record 一段时间方便前端看 exit；定时清扫（store dead 条目保留）
        setTimeout(() => this.sessions.delete(meta.id), 60_000);
      });
      return () => {
        disposeOnExit();
        disposeExitReason();
      };
    })();
    this.sessions.set(meta.id, record);
  }

  input(id: string, data: string | Uint8Array): boolean {
    const r = this.sessions.get(id);
    if (!r || r.meta.status !== "running") return false;
    r.pty.write(data);
    r.meta.lastActive = Date.now();
    return true;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const r = this.sessions.get(id);
    if (!r || r.meta.status !== "running") return false;
    r.pty.resize(cols, rows);
    return true;
  }

  /**
   * "kill" 默认入口语义（web kill 按钮 / CLI `cc-remote kill`）：
   *   - origin='spawn' tmux session  → TMUX_REAL_KILL（真杀）
   *   - origin='adopt' tmux session  → unadopt（只 detach + 从 store 移除，**不**杀 tmux session）
   *   - 非 tmux fallback path         → SIGHUP / SIGKILL
   *
   * 真要把 adopted session 也彻底杀掉走 forceTmuxKill。
   */
  kill(id: string): boolean {
    const r = this.sessions.get(id);
    if (!r) return false;
    if (r.tmuxBacked) {
      if (r.origin === "adopt") {
        // unadopt: detach + 删 store + 删 record（tmux session 保留）
        this.unadoptInternal(r);
      } else {
        // 用户主动 kill → 标记为 intentional，onExit 时从 store 移除而不是标 dead
        r.intentionalKill = true;
        // 真杀：tmux kill-session（用特殊 signal 标记区分 detach vs 真 kill）
        r.pty.kill("TMUX_REAL_KILL");
      }
    } else {
      r.intentionalKill = true;
      r.pty.kill("SIGHUP");
      setTimeout(() => {
        const still = this.sessions.get(id);
        if (still && still.meta.status === "running") still.pty.kill("SIGKILL");
      }, 3000);
    }
    return true;
  }

  /**
   * 强制真杀对应 tmux session（CLI `cc-remote tmux-kill <id>` 入口）。
   * 用于显式杀掉 adopted session 背后的真 tmux session。
   */
  forceTmuxKill(id: string): boolean {
    const r = this.sessions.get(id);
    if (!r) return false;
    r.intentionalKill = true;
    if (r.tmuxBacked) {
      r.pty.kill("TMUX_REAL_KILL");
    } else {
      r.pty.kill("SIGHUP");
      setTimeout(() => {
        const still = this.sessions.get(id);
        if (still && still.meta.status === "running") still.pty.kill("SIGKILL");
      }, 3000);
    }
    return true;
  }

  /** unadopt 内部实现：只关 attach + 删 store + 删 record，**不**杀 tmux session。 */
  private unadoptInternal(r: SessionRecord): void {
    r.meta.status = "exited";
    // pty.kill() 不传 TMUX_REAL_KILL → 默认 detach 路径
    try {
      r.pty.kill();
    } catch {
      // ignore
    }
    // 通知订阅者（unadopt = intentional, reason: tmux-killed intentional）
    const reason: ExitReason = { kind: "tmux-killed", intentional: true };
    for (const l of r.exitListeners) {
      try {
        l(0, reason);
      } catch {
        // ignore
      }
    }
    r.disposeData();
    r.disposeExit();
    this.store.remove(r.meta.id);
    this.sessions.delete(r.meta.id);
  }

  /**
   * D.3: resume a dead session by spawning a new session with claude/codex --resume <cliSessionId>.
   * On success removes the old dead store entry and returns the new live session.
   */
  resumeDead(deadSessionId: string): { ok: true; oldSessionId: string; session: Session } | { ok: false; reason: string } {
    const stored = this.store.get(deadSessionId);
    if (!stored) return { ok: false, reason: `dead session not found: ${deadSessionId}` };
    if (stored.status !== "dead") return { ok: false, reason: `session is not dead (status=${stored.status ?? "running"})` };
    if (stored.origin === "adopt") return { ok: false, reason: "adopted sessions cannot be resumed (no cliSessionId)" };
    if (!stored.cliSessionId) return { ok: false, reason: "no cliSessionId recorded — cannot resume" };

    const r = this.spawn({
      cli: stored.cli,
      cwd: stored.cwd,
      resumeFrom: { cli: stored.cli, sessionId: stored.cliSessionId, mode: "in-place" },
    });
    if (!r.ok) return { ok: false, reason: r.reason };

    // Remove the old dead entry now that we have a live replacement
    this.store.remove(deadSessionId);
    return { ok: true, oldSessionId: deadSessionId, session: r.session };
  }

  subscribe(
    id: string,
    onData: DataListener,
    onExit: ExitListener,
  ): { ok: false } | { ok: true; replay: string[]; unsubscribe: () => void } {
    const r = this.sessions.get(id);
    if (!r) return { ok: false };
    r.dataListeners.add(onData);
    r.exitListeners.add(onExit);
    return {
      ok: true,
      replay: r.buffer.map((b) => b.b64),
      unsubscribe: () => {
        r.dataListeners.delete(onData);
        r.exitListeners.delete(onExit);
      },
    };
  }

  /** 拿当前 ring buffer 快照（不挂订阅）。cloud-ws 在浏览器 attach 时推给 DO 用。 */
  snapshot(id: string): string[] {
    const r = this.sessions.get(id);
    if (!r) return [];
    return r.buffer.map((b) => b.b64);
  }

  /**
   * 优雅关闭：daemon SIGTERM 时调。
   *
   * tmux 路径：只关 attach client（pty.kill 默认 detach），不杀 tmux session
   * fallback 路径：真杀子进程（保持旧行为）
   */
  async shutdown(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    for (const id of ids) {
      const r = this.sessions.get(id);
      if (!r) continue;
      if (r.tmuxBacked) {
        // detach only：不传 TMUX_REAL_KILL
        r.pty.kill();
        r.disposeData();
        r.disposeExit();
      } else {
        r.pty.kill("SIGHUP");
      }
    }
    if (this.sessions.size > 0 && !ids.every((id) => this.sessions.get(id)?.tmuxBacked)) {
      // 仅当有 fallback session 时才需要等子进程死
      await new Promise((r) => setTimeout(r, 1500));
    }
    this.sessions.clear();
  }

  private appendBuffer(r: SessionRecord, b64: string) {
    const size = b64.length;
    r.buffer.push({ size, b64 });
    r.bufferBytes += size;
    while (r.bufferBytes > RING_BUFFER_BYTES && r.buffer.length > 1) {
      const oldest = r.buffer.shift()!;
      r.bufferBytes -= oldest.size;
    }
  }
}

/**
 * 构造启动参数：
 *   1. resumeFrom 时按 cli + mode 拼基础参数
 *   2. options 里有 permission mode / model / sandbox 等再追加对应 flag
 *
 * Claude:
 *   - 默认 fork:    --resume <id> --fork-session
 *   - in-place:     --resume <id>           (与原 session 共写一个 jsonl, 用户已确认)
 *   - options:      --permission-mode <m> / --dangerously-skip-permissions / --model <name>
 *
 * Codex:
 *   - 默认 fork:    fork <id>               (顶级 interactive 子命令)
 *   - in-place:     resume <id>             (顶级 interactive 子命令)
 *   - 不使用 `exec resume`（非交互 batch 路径）
 *   - options:      --sandbox <m> / --ask-for-approval <p> / --model <name>
 *                   / --dangerously-bypass-approvals-and-sandbox
 *
 * 注意：codex 的 fork/resume 是顶级 subcommand，必须放在所有 option 之前，否则
 * codex 会把它当成 prompt 文本。所以这里先 push resume 子命令，options 紧跟其后
 * （codex 把 model/sandbox 这类 -c 之前的 option 也允许放在 subcommand 之后）。
 * 为安全起见我们对 codex 把 options 放在 subcommand **之前**：codex 实测 option
 * 写在子命令前是兼容的（与顶级 interactive CLI 共享 option set）。
 */
export function buildSpawnArgs(req: SpawnRequest): string[] {
  const args: string[] = [];

  // ---- 通用 / cli 专属 options ----
  const opt = req.options;
  if (req.cli === "claude") {
    if (opt?.permissionMode) {
      args.push("--permission-mode", opt.permissionMode);
    }
    if (opt?.dangerouslySkipPermissions) {
      args.push("--dangerously-skip-permissions");
    }
    if (opt?.model) {
      args.push("--model", opt.model);
    }
  } else if (req.cli === "codex") {
    if (opt?.model) {
      args.push("--model", opt.model);
    }
    if (opt?.codexSandbox) {
      args.push("--sandbox", opt.codexSandbox);
    }
    if (opt?.codexAskForApproval) {
      args.push("--ask-for-approval", opt.codexAskForApproval);
    }
    if (opt?.codexDangerouslyBypass) {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    }
  }

  // ---- resume 基础参数（必须放在 codex subcommand 位置）----
  if (req.resumeFrom) {
    const { cli, sessionId, mode } = req.resumeFrom;
    if (cli === "claude") {
      args.push("--resume", sessionId);
      if (mode === "fork") args.push("--fork-session");
    } else {
      // codex: subcommand 风格，subcommand 放最后（option 在前）
      args.push(mode === "fork" ? "fork" : "resume", sessionId);
    }
  }

  return args;
}
