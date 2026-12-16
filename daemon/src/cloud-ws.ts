/**
 * P1 outbound WSS：daemon ↔ Cloudflare Worker 单 DO 长连。
 *
 * 设计：单条 WSS，所有 session 的帧通过 frame.sessionId 多路复用。
 *   - heartbeat 25s（避 CF idle timeout）
 *   - exp backoff 重连
 *   - data 帧 coalesce：50ms 或 64KB 触发一次合并发送
 *   - 控制帧（spawn-ok / exit / session-list-result）即时发送
 *
 * 这是修了 Codex 发现的"三 DO 互不通气"问题之后的版本：之前每个 session 一条 WSS
 * 各连各的 DO instance，浏览器又连自己的 DO，三方永远不会话；现在统一走单 DO，
 * DO 内部多路分发。
 */
import { WebSocket } from "ws";
import type { Frame } from "@cc-remote/shared";
import { decodeFrame, encodeFrame } from "@cc-remote/shared";
import type { SessionManager } from "./session";
import { scanDirs } from "./dir-scanner";
import { HistoryStore } from "./history-store";
import type { Config } from "./config";
import { redactFrame } from "./redact";
import { stripTerminalReportsFromInput } from "./input-filter";

interface CloudWsOptions {
  bridgeUrl: string;
  bridgeToken: string;
  manager: SessionManager;
  allowedDirs: string[];
  /** 可选注入；缺省内部 new 一个 (daemon 入口 cli.ts 不需要知道这件事) */
  history?: HistoryStore;
  /** 与 history 二选一：传 cfg 让 CloudBridge 自己 new HistoryStore（向后兼容入口）。 */
  cfg?: Config;
  /**
   * 多 daemon 联邦 Phase 3：daemon 名称。
   * 注入到出口 WS URL 的 ?name= query，以及所有上行帧的 daemonName 字段。
   */
  daemonName?: string;
}

const HEARTBEAT_MS = 25_000;
const COALESCE_MS = 50;
const COALESCE_BYTES = 64 * 1024;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 30_000;

interface SessionPipe {
  sessionId: string;
  unsubscribe: () => void;
  coalesceBuffer: Buffer[];
  coalesceBytes: number;
  coalesceTimer: NodeJS.Timeout | null;
}

export class CloudBridge {
  private ws: WebSocket | null = null;
  private retries = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private pipes = new Map<string, SessionPipe>();
  private closing = false;
  private history: HistoryStore;

  constructor(private opts: CloudWsOptions) {
    if (opts.history) {
      this.history = opts.history;
    } else {
      // 合成最小 Config —— HistoryStore 只用 allowedDirs（透过 isCwdAllowed）
      const cfg: Config = opts.cfg ?? {
        localWsPort: 0,
        allowedDirs: opts.allowedDirs,
        claudeBinary: "claude",
        codexBinary: "codex",
        configDir: "",
      };
      this.history = new HistoryStore(cfg);
    }
  }

  start() {
    this.connect();
  }

  async stop() {
    this.closing = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const pipe of this.pipes.values()) {
      if (pipe.coalesceTimer) clearTimeout(pipe.coalesceTimer);
      pipe.unsubscribe();
    }
    this.pipes.clear();
    if (this.ws && this.ws.readyState === this.ws.OPEN) {
      this.ws.close(1000, "shutdown");
    }
  }

  private bridgeUrl(): string {
    const u = new URL(this.opts.bridgeUrl);
    u.pathname = "/ws/bridge";
    u.searchParams.set("bt", this.opts.bridgeToken);
    // Phase 3: 多 daemon 联邦 — 上行带 ?name= 供 DO 路由
    if (this.opts.daemonName) {
      u.searchParams.set("name", this.opts.daemonName);
    }
    return u.toString();
  }

  private connect() {
    if (this.closing) return;
    const ws = new WebSocket(this.bridgeUrl());
    this.ws = ws;
    ws.on("open", () => {
      this.retries = 0;
      console.log(
        JSON.stringify({
          level: "info",
          msg: "cloud bridge connected",
          ts: new Date().toISOString(),
        }),
      );
      this.send({ t: "hello", role: "daemon", token: this.opts.bridgeToken });
      this.send({ t: "session-list-result", sessions: this.opts.manager.list() });
      // 重连场景：旧 pipes 仍在 SessionManager 上订阅，但订阅写出去时走的是
      // 已死的 WS（silent drop），且 openPipe 是幂等的 → 不会重 replay。
      // 清掉旧 pipes 让下面循环用 fresh sub.replay 把 daemon ring buffer
      // 重发给 DO，恢复 DO 端的 per-session buffer。
      // 首连时 pipes 是空 Map，clearing 是 no-op。
      for (const pipe of this.pipes.values()) {
        if (pipe.coalesceTimer) clearTimeout(pipe.coalesceTimer);
        pipe.unsubscribe();
      }
      this.pipes.clear();
      for (const s of this.opts.manager.list()) {
        this.openPipe(s.id);
      }
      this.heartbeatTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          this.send({ t: "ping", ts: Date.now() });
        }
      }, HEARTBEAT_MS);
    });
    ws.on("message", (raw) => {
      let frame: Frame;
      try {
        frame = decodeFrame(raw.toString());
      } catch {
        return;
      }
      this.handleIncoming(frame);
    });
    ws.on("close", () => {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      this.ws = null;
      this.scheduleReconnect();
    });
    ws.on("error", () => {
      // close 会跟着触发
    });
  }

  private scheduleReconnect() {
    if (this.closing) return;
    const base = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_BASE_MS * Math.pow(2, Math.min(this.retries, 6)),
    );
    // ±15% jitter 防多 daemon 同时重连打 Worker 造成惊群
    const delay = base * (0.85 + Math.random() * 0.3);
    this.retries++;
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private send(frame: Frame) {
    if (!this.ws || this.ws.readyState !== this.ws.OPEN) return;
    // Phase 3: 多 daemon 联邦 — 所有上行帧注入 daemonName（DO 也会兜底注入，双保险）。
    // 注入在 redactFrame 之前，redact 不会过滤 daemonName 字段（它是合法标识符）。
    const tagged: Frame = this.opts.daemonName
      ? ({ ...frame, daemonName: this.opts.daemonName } as Frame)
      : frame;
    // spec 「安全红线」§7：daemon → worker 这一段经过 CF 边缘，
    // 上行任何帧都要先过 secret 过滤器（主要是 data 帧的 PTY 输出，
    // 兼带过 spawn-fail.reason / history 消息 / error.message 等文本字段）。
    const safe = redactFrame(tagged);
    try {
      this.ws.send(encodeFrame(safe));
    } catch {
      // ignore
    }
  }

  private handleIncoming(frame: Frame) {
    switch (frame.t) {
      case "session-list":
        this.send({ t: "session-list-result", sessions: this.opts.manager.list() });
        return;

      case "list-dirs":
        this.send({ t: "list-dirs-result", dirs: scanDirs(this.opts.allowedDirs) });
        return;

      case "spawn": {
        const r = this.opts.manager.spawn({
          cli: frame.cli,
          cwd: frame.cwd,
          alias: frame.alias,
          cols: frame.cols,
          rows: frame.rows,
          options: frame.options,
        });
        if (r.ok) {
          this.send({ t: "spawn-ok", session: r.session });
          this.openPipe(r.session.id);
        } else {
          this.send({ t: "spawn-fail", reason: r.reason });
        }
        return;
      }

      case "attach": {
        // 浏览器订阅：DO 自己有 per-session buffer 在 attach 时回放给新 conn，
        // 但 DO buffer 可能是空的（DO 被 idle-evict / 从没收过这个 session 的 data /
        // 该 session 一直 idle 没新输出）→ 浏览器拿到空 attach-ok 看到一片空。
        //
        // 修：daemon 收到 attach 转发后，**主动推一次 ring buffer 快照**给 DO。
        // DO 收到 data 帧后会 broadcast 给所有 attached conn，新 conn 看到完整
        // 历史。已 attached 的旧 conn 会看到一次重放（多设备场景的可接受 trade-off）。
        const pipeExists = this.pipes.has(frame.sessionId);
        this.openPipe(frame.sessionId);
        if (pipeExists) {
          // openPipe 是幂等的，已存在时不会走 sub.replay；手动推一次 snapshot
          const pipe = this.pipes.get(frame.sessionId);
          if (pipe) {
            const snapshot = this.opts.manager.snapshot(frame.sessionId);
            for (const b64 of snapshot) {
              this.enqueueData(pipe, b64);
            }
          }
        }
        return;
      }

      case "detach":
        // pipe 保持开（其他端可能仍在订阅），不动
        return;

      case "input": {
        const bytes = Buffer.from(frame.b64, "base64");
        // 过滤 xterm.js 串扰到 input 通道的 terminal-report 响应（DA1/DA2/CPR），
        // 防止 codex 等 CLI 把 `\x1b[?0;276;0c` 当用户键入显示成垃圾字符。
        const cleaned = stripTerminalReportsFromInput(bytes);
        this.opts.manager.input(frame.sessionId, cleaned);
        return;
      }

      case "resize":
        this.opts.manager.resize(frame.sessionId, frame.cols, frame.rows);
        return;

      case "kill":
        this.opts.manager.kill(frame.sessionId);
        return;

      case "force-kill":
        this.opts.manager.forceTmuxKill(frame.sessionId);
        return;

      case "list-tmux":
        this.send({
          t: "list-tmux-result",
          sessions: this.opts.manager.listTmuxCandidates(),
        });
        return;

      case "adopt": {
        const r = this.opts.manager.adoptTmux({
          tmuxName: frame.tmuxName,
          cli: frame.cli,
          alias: frame.alias,
        });
        if (r.ok) {
          this.send({ t: "adopt-ok", session: r.session });
          this.openPipe(r.session.id);
        } else {
          this.send({ t: "adopt-fail", reason: r.reason });
        }
        return;
      }

      case "list-history": {
        const { entries, hasMore } = this.history.list({
          cli: frame.cli,
          limit: frame.limit,
          beforeMtime: frame.beforeMtime,
        });
        this.send({ t: "list-history-result", entries, hasMore });
        return;
      }

      case "history-preview": {
        const r = this.history.loadPreview(frame.id, frame.cli);
        if ("error" in r) {
          this.send({
            t: "history-preview-result",
            cli: frame.cli,
            id: frame.id,
            messages: [],
          });
        } else {
          this.send({
            t: "history-preview-result",
            cli: frame.cli,
            id: frame.id,
            messages: r.messages,
          });
        }
        return;
      }

      case "live-chat-tail": {
        const r = this.opts.manager.get(frame.sessionId);
        if (!r) {
          this.send({
            t: "live-chat-result",
            sessionId: frame.sessionId,
            ok: false,
            reason: `session not found: ${frame.sessionId}`,
            messages: [],
          });
          return;
        }
        const { cwd, cli } = r.meta;
        const cliSessionId = this.opts.manager.getCliSessionId(frame.sessionId);
        const jsonlPath = this.history.findLiveJsonlForSession(cwd, cli, cliSessionId);
        if (!jsonlPath) {
          this.send({
            t: "live-chat-result",
            sessionId: frame.sessionId,
            ok: false,
            reason: `no jsonl found for cwd=${cwd} (cli=${cli})`,
            cli,
            messages: [],
          });
          return;
        }
        const sinceIndex = frame.sinceIndex ?? 0;
        const result = this.history.tailChat(frame.sessionId, jsonlPath, cli, sinceIndex);
        this.send({
          t: "live-chat-result",
          sessionId: frame.sessionId,
          ok: true,
          cli,
          jsonlPath,
          unchanged: result.unchanged,
          appendFrom: result.appendFrom,
          messages: result.messages,
          currentTasks: result.currentTasks,
        });
        return;
      }

      case "resume-history": {
        const list = this.history.list({ cli: frame.cli });
        const entry = list.entries.find((e) => e.id === frame.id);
        if (!entry) {
          this.send({
            t: "resume-history-fail",
            reason: `history not found: ${frame.id}`,
          });
          return;
        }
        if (!entry.cwd) {
          this.send({
            t: "resume-history-fail",
            reason: `cannot resume: cwd unknown for ${frame.id}`,
          });
          return;
        }
        if (entry.resumable !== "ok") {
          this.send({
            t: "resume-history-fail",
            reason: `cannot resume: status=${entry.resumable}`,
          });
          return;
        }
        const r = this.opts.manager.spawn({
          cli: frame.cli,
          cwd: entry.cwd,
          cols: frame.cols,
          rows: frame.rows,
          resumeFrom: { cli: frame.cli, sessionId: frame.id, mode: frame.mode },
        });
        if (r.ok) {
          this.send({ t: "resume-history-ok", session: r.session });
          this.openPipe(r.session.id);
        } else {
          this.send({ t: "resume-history-fail", reason: r.reason });
        }
        return;
      }

      case "paste-image": {
        (async () => {
          try {
            const { writePasteImage } = await import("./paste-image");
            const path = await writePasteImage(frame.b64, frame.mime, frame.filename);
            this.opts.manager.input(frame.sessionId, path + " ");
          } catch (e) {
            console.warn("[paste-image] write failed:", (e as Error).message);
          }
        })();
        return;
      }

      case "resume-dead": {
        const r = this.opts.manager.resumeDead(frame.sessionId);
        if (r.ok) {
          this.send({ t: "resume-dead-ok", oldSessionId: r.oldSessionId, session: r.session });
          this.openPipe(r.session.id);
        } else {
          this.send({ t: "resume-dead-fail", sessionId: frame.sessionId, reason: r.reason });
        }
        return;
      }

      case "ping":
        this.send({ t: "pong", ts: frame.ts });
        return;

      case "pong":
        return;

      default:
        return;
    }
  }

  /** 给某个 session 在 SessionManager 上挂订阅，输出 coalesce 后通过单 WSS 上行。 */
  private openPipe(sessionId: string): void {
    if (this.pipes.has(sessionId)) return;
    const pipe: SessionPipe = {
      sessionId,
      unsubscribe: () => {},
      coalesceBuffer: [],
      coalesceBytes: 0,
      coalesceTimer: null,
    };
    const sub = this.opts.manager.subscribe(
      sessionId,
      (b64) => this.enqueueData(pipe, b64),
      (code, reason) => {
        this.flush(pipe);
        this.send({ t: "exit", sessionId, code, reason });
        this.closePipe(sessionId);
      },
    );
    if (!sub.ok) {
      return;
    }
    pipe.unsubscribe = sub.unsubscribe;
    // replay ring buffer：把现有缓存喂入 coalesce，不直接发避免阻塞
    for (const b64 of sub.replay) {
      this.enqueueData(pipe, b64);
    }
    this.pipes.set(sessionId, pipe);
  }

  private enqueueData(pipe: SessionPipe, b64: string) {
    const buf = Buffer.from(b64, "base64");
    pipe.coalesceBuffer.push(buf);
    pipe.coalesceBytes += buf.length;
    if (pipe.coalesceBytes >= COALESCE_BYTES) {
      this.flush(pipe);
    } else if (!pipe.coalesceTimer) {
      pipe.coalesceTimer = setTimeout(() => this.flush(pipe), COALESCE_MS);
    }
  }

  private flush(pipe: SessionPipe) {
    if (pipe.coalesceTimer) {
      clearTimeout(pipe.coalesceTimer);
      pipe.coalesceTimer = null;
    }
    if (pipe.coalesceBuffer.length === 0) return;
    const merged = Buffer.concat(pipe.coalesceBuffer);
    pipe.coalesceBuffer = [];
    pipe.coalesceBytes = 0;
    this.send({
      t: "data",
      sessionId: pipe.sessionId,
      seq: 0, // DO 会盖上自己的 seq
      b64: merged.toString("base64"),
    });
  }

  private closePipe(sessionId: string) {
    const pipe = this.pipes.get(sessionId);
    if (!pipe) return;
    if (pipe.coalesceTimer) clearTimeout(pipe.coalesceTimer);
    pipe.unsubscribe();
    this.pipes.delete(sessionId);
  }
}
