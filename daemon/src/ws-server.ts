/**
 * 本地 server：浏览器直连 daemon 的 127.0.0.1:7777。
 *
 * 同一个端口同时跑：
 *   - WebSocket（路径无限制；走 upgrade handler）—— 原 cc-remote 流（spawn / attach / sessions）
 *   - HTTP /api/opc/*              —— One-Person Company viewer JSON 数据接口
 *   - HTTP 静态 web/dist/*         —— 让 http://127.0.0.1:7777 在 prod-style 下直接出页面
 *
 * 用 `ws` 库 + node:http；`noServer: true` 模式手动接 upgrade。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { WebSocketServer } from "ws";
import { decodeFrame, encodeFrame, type Frame } from "@cc-remote/shared";
import type { SessionManager } from "./session";
import { scanDirs } from "./dir-scanner";
import type { Config } from "./config";
import { HistoryStore } from "./history-store";
import { createOpcHttpHandler } from "./opc/http-handler";
import { stripTerminalReportsFromInput } from "./input-filter";

interface ConnState {
  attachedSessionId: string | null;
  unsubscribe: (() => void) | null;
}

export function startLocalWsServer(opts: {
  port: number;
  manager: SessionManager;
  cfg: Config;
  /** 可选注入；缺省内部 new 一个 (daemon 入口 cli.ts 不需要知道这件事) */
  history?: HistoryStore;
}): { close: () => Promise<void> } {
  const history = opts.history ?? new HistoryStore(opts.cfg);
  const opcHandler = createOpcHttpHandler();
  const staticRoot = resolveWebDist();

  const httpServer = createServer(async (req, res) => {
    try {
      // 1) OPC API
      if (await opcHandler.handle(req, res)) return;

      // 2) GET /healthz —— 轻量探活，纯文本
      if (req.method === "GET" && (req.url === "/healthz" || req.url === "/health")) {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("ok");
        return;
      }

      // 3) 静态 web/dist（若已 build）
      if (req.method === "GET" && staticRoot) {
        await serveStatic(req, res, staticRoot);
        return;
      }

      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
    } catch (err) {
      try {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end(String(err));
      } catch {
        // ignore
      }
    }
  });

  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    const state: ConnState = { attachedSessionId: null, unsubscribe: null };

    const send = (frame: Frame) => {
      if (ws.readyState !== ws.OPEN) return;
      try {
        ws.send(encodeFrame(frame));
      } catch {
        // ignore
      }
    };

    ws.on("message", (raw) => {
      let frame: Frame;
      try {
        frame = decodeFrame(raw.toString());
      } catch (e) {
        send({ t: "error", message: "invalid frame: " + (e as Error).message });
        return;
      }
      handleFrame(frame, state, send, opts.manager, opts.cfg, history);
    });

    ws.on("close", () => {
      if (state.unsubscribe) state.unsubscribe();
    });

    send({ t: "hello-ok" });
  });

  httpServer.listen(opts.port, "127.0.0.1");

  return {
    async close() {
      return new Promise<void>((resolveDone) => {
        wss.close(() => {
          httpServer.close(() => resolveDone());
        });
      });
    },
  };
}

/**
 * 找 web/dist 目录。优先 env `CC_REMOTE_WEB_DIST`；否则相对 daemon 源码定位 ../../web/dist。
 * 找不到（未 build）就返回 null，daemon 仍正常起，只是 `/` 不响应。
 */
function resolveWebDist(): string | null {
  const fromEnv = process.env.CC_REMOTE_WEB_DIST;
  if (fromEnv && existsSync(fromEnv)) return resolve(fromEnv);
  // 源码：daemon/src/ws-server.ts -> ../../web/dist
  // 编译：daemon/dist/ws-server.js -> ../../web/dist
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "..", "web", "dist"),
    resolve(here, "..", "..", "..", "web", "dist"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
) {
  const url = req.url ?? "/";
  const path = url.split("?", 1)[0] ?? "/";
  const rel = path === "/" ? "/index.html" : path;
  // 路径穿越保护
  const candidate = resolve(join(root, normalize(rel)));
  if (!candidate.startsWith(root + sep) && candidate !== root) {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end("bad path");
    return;
  }
  let filePath = candidate;
  let isFile = false;
  try {
    const s = statSync(filePath);
    isFile = s.isFile();
  } catch {
    isFile = false;
  }
  // SPA fallback：路径不存在 + 不是 /assets/* / 非静态扩展名 → 回退 index.html
  if (!isFile) {
    const ext = extname(filePath);
    const looksLikeAsset = ext !== "" && ext !== ".html";
    if (looksLikeAsset) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    filePath = join(root, "index.html");
    if (!existsSync(filePath)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
  }
  const ext = extname(filePath).toLowerCase();
  const mime = MIME[ext] ?? "application/octet-stream";
  const body = await readFile(filePath);
  res.writeHead(200, {
    "content-type": mime,
    "content-length": body.length.toString(),
    // 避免开发期缓存咬住老 bundle
    "cache-control": "no-cache",
  });
  res.end(body);
}

function handleFrame(
  frame: Frame,
  state: ConnState,
  send: (f: Frame) => void,
  mgr: SessionManager,
  cfg: Config,
  history: HistoryStore,
) {
  switch (frame.t) {
    case "hello":
      // P0 本地 WS 不校验 token
      send({ t: "hello-ok" });
      return;

    case "session-list":
      send({ t: "session-list-result", sessions: mgr.list() });
      return;

    case "list-dirs":
      send({ t: "list-dirs-result", dirs: scanDirs(cfg.allowedDirs) });
      return;

    case "spawn": {
      const r = mgr.spawn({
        cli: frame.cli,
        cwd: frame.cwd,
        alias: frame.alias,
        cols: frame.cols,
        rows: frame.rows,
        options: frame.options,
      });
      if (r.ok) send({ t: "spawn-ok", session: r.session });
      else send({ t: "spawn-fail", reason: r.reason });
      return;
    }

    case "attach": {
      // detach previous
      if (state.unsubscribe) state.unsubscribe();
      state.attachedSessionId = frame.sessionId;
      const sub = mgr.subscribe(
        frame.sessionId,
        (b64) => send({ t: "data", sessionId: frame.sessionId, seq: 0, b64 }),
        (code, reason) => send({ t: "exit", sessionId: frame.sessionId, code, reason }),
      );
      if (!sub.ok) {
        send({ t: "error", message: `session not found: ${frame.sessionId}` });
        state.attachedSessionId = null;
        return;
      }
      state.unsubscribe = sub.unsubscribe;
      send({ t: "attach-ok", sessionId: frame.sessionId, seq: 0 });
      // replay ring buffer
      for (const b64 of sub.replay) {
        send({ t: "data", sessionId: frame.sessionId, seq: 0, b64 });
      }
      return;
    }

    case "detach": {
      if (state.unsubscribe) {
        state.unsubscribe();
        state.unsubscribe = null;
      }
      state.attachedSessionId = null;
      return;
    }

    case "input": {
      const bytes = Buffer.from(frame.b64, "base64");
      // 过滤 xterm.js 串扰到 input 通道的 terminal-report 响应（DA1/DA2/CPR），
      // 防止 codex 等 CLI 把 `\x1b[?0;276;0c` 当用户键入显示成垃圾字符。
      const cleaned = stripTerminalReportsFromInput(bytes);
      mgr.input(frame.sessionId, cleaned);
      return;
    }

    case "resize":
      mgr.resize(frame.sessionId, frame.cols, frame.rows);
      return;

    case "kill":
      mgr.kill(frame.sessionId);
      return;

    case "force-kill":
      mgr.forceTmuxKill(frame.sessionId);
      return;

    case "list-tmux":
      send({ t: "list-tmux-result", sessions: mgr.listTmuxCandidates() });
      return;

    case "adopt": {
      const r = mgr.adoptTmux({
        tmuxName: frame.tmuxName,
        cli: frame.cli,
        alias: frame.alias,
      });
      if (r.ok) send({ t: "adopt-ok", session: r.session });
      else send({ t: "adopt-fail", reason: r.reason });
      return;
    }

    case "list-history": {
      const { entries, hasMore } = history.list({
        cli: frame.cli,
        limit: frame.limit,
        beforeMtime: frame.beforeMtime,
      });
      send({ t: "list-history-result", entries, hasMore });
      return;
    }

    case "history-preview": {
      const r = history.loadPreview(frame.id, frame.cli);
      if ("error" in r) {
        send({
          t: "history-preview-result",
          cli: frame.cli,
          id: frame.id,
          messages: [],
        });
      } else {
        send({
          t: "history-preview-result",
          cli: frame.cli,
          id: frame.id,
          messages: r.messages,
        });
      }
      return;
    }

    case "live-chat-tail": {
      const r = mgr.get(frame.sessionId);
      if (!r) {
        send({
          t: "live-chat-result",
          sessionId: frame.sessionId,
          ok: false,
          reason: `session not found: ${frame.sessionId}`,
          messages: [],
        });
        return;
      }
      const { cwd, cli } = r.meta;
      const cliSessionId = mgr.getCliSessionId(frame.sessionId);
      const jsonlPath = history.findLiveJsonlForSession(cwd, cli, cliSessionId);
      if (!jsonlPath) {
        send({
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
      const result = history.tailChat(frame.sessionId, jsonlPath, cli, sinceIndex);
      send({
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
      // 拉 cwd（list 阶段已经知道，但浏览器 client 也可能直接发——保险起见再查一次）
      const list = history.list({ cli: frame.cli });
      const entry = list.entries.find((e) => e.id === frame.id);
      if (!entry) {
        send({ t: "resume-history-fail", reason: `history not found: ${frame.id}` });
        return;
      }
      if (!entry.cwd) {
        send({
          t: "resume-history-fail",
          reason: `cannot resume: cwd unknown for ${frame.id}`,
        });
        return;
      }
      if (entry.resumable !== "ok") {
        send({
          t: "resume-history-fail",
          reason: `cannot resume: status=${entry.resumable}`,
        });
        return;
      }
      const r = mgr.spawn({
        cli: frame.cli,
        cwd: entry.cwd,
        cols: frame.cols,
        rows: frame.rows,
        resumeFrom: { cli: frame.cli, sessionId: frame.id, mode: frame.mode },
      });
      if (r.ok) send({ t: "resume-history-ok", session: r.session });
      else send({ t: "resume-history-fail", reason: r.reason });
      return;
    }

    case "paste-image": {
      (async () => {
        try {
          const { writePasteImage } = await import("./paste-image");
          const path = await writePasteImage(frame.b64, frame.mime, frame.filename);
          mgr.input(frame.sessionId, path + " ");
        } catch (e) {
          console.warn("[paste-image] write failed:", (e as Error).message);
        }
      })();
      return;
    }

    case "resume-dead": {
      const r = mgr.resumeDead(frame.sessionId);
      if (r.ok) send({ t: "resume-dead-ok", oldSessionId: r.oldSessionId, session: r.session });
      else send({ t: "resume-dead-fail", sessionId: frame.sessionId, reason: r.reason });
      return;
    }

    case "ping":
      send({ t: "pong", ts: frame.ts });
      return;

    default:
      // ignore browser-side / unsupported on daemon
      return;
  }
}
