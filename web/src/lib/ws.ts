/**
 * 浏览器侧 WS 客户端。P0 直连 daemon (ws://localhost:7777)，P1 改为连 Worker。
 *
 * 单例：整个 app 共享一条 WS。监听 + 重连 + 帧路由。
 *
 * Phase 4：send() 对 browser→daemon 控制帧自动注入 targetDaemon（from useDaemonsStore）。
 * currentDaemon === null 时帧暂存进 pendingFrames，daemon list 拉到后 flush。
 */
import { create } from "zustand";
import { decodeFrame, encodeFrame, type Frame } from "@cc-remote/shared";

type Status = "disconnected" | "connecting" | "connected";

/**
 * 致命的鉴权错误 —— 自动重连救不回来，必须用户介入（续期 / 重绑）。
 * 跟 worker /ws-ticket 和 /token/refresh 401 JSON body 里的 `error` 字段对齐。
 * 加 "kicked"（WS close code 4001）。
 *
 * 不在此枚举里的（network / expired-ticket / missing-ticket）是可恢复的，
 * 继续走 exp backoff，不暴露给 UI。
 */
export type ConnectionErrorReason =
  | "expired"
  | "jti-revoked"
  | "device-revoked"
  | "invalid-signature"
  | "malformed"
  | "wrong-scope"
  | "missing-token"
  | "kicked"
  /** 连续 N 次 WS 握手失败但 401 路径没拒（server down / 网络断 / CF 出口被挡 / DNS）。
   *  跟其他 reason 不同：是"可恢复但需要用户介入"，给重试按钮而不是重绑。 */
  | "connection-stuck";

/** 触发 connection-stuck 的失败次数阈值。指数 backoff 下大约对应 30+30+30+30+30 = 2.5min。 */
const STUCK_THRESHOLD = 5;

/** btoa helper for UTF-8 input. 跟 Session.tsx 里那份一致；放这里是因为 sendInput 内部用。 */
function b64utf8(s: string): string {
  return btoa(unescape(encodeURIComponent(s)));
}

interface WsState {
  status: Status;
  url: string;
  token: string | null;
  /** 致命鉴权错误，null = 没有未处理的错误。设置后停止重连。 */
  connectionError: ConnectionErrorReason | null;
  /** 短暂提示（非阻塞，自动消失），用于 idle 自动重连之类的轻量通知。 */
  transientNotice: string | null;
  setUrl: (u: string) => void;
  setToken: (t: string | null) => void;
  setConnectionError: (e: ConnectionErrorReason | null) => void;
  setTransientNotice: (n: string | null) => void;
}

function mapErrorReason(s: string | undefined): ConnectionErrorReason | null {
  switch (s) {
    case "expired":
    case "jti-revoked":
    case "device-revoked":
    case "invalid-signature":
    case "malformed":
    case "wrong-scope":
    case "missing-token":
      return s;
    // "expired-ticket" / "missing-ticket" / 其它 = 可恢复，返回 null 触发重连
    default:
      return null;
  }
}

// 优先用 build 时注入的 VITE_WORKER_URL，转 wss 协议加上 /ws/browser 路径
const DEFAULT_URL = (() => {
  const fromEnv = import.meta.env.VITE_WORKER_URL as string | undefined;
  if (fromEnv) {
    return fromEnv.replace(/^https?:/, "wss:").replace(/\/$/, "") + "/ws/browser";
  }
  if (typeof window !== "undefined" && window.location.hostname !== "localhost") {
    return `wss://${window.location.host}/ws/browser`;
  }
  return "ws://localhost:7777";
})();

/**
 * 从 ws(s) URL 还原 http(s) origin（用于调 /ws-ticket）。
 *   wss://host/path -> https://host
 *   ws://host/path  -> http://host
 */
function httpOriginFromWsUrl(wsUrl: string): string {
  try {
    const u = new URL(wsUrl);
    const proto = u.protocol === "wss:" ? "https:" : "http:";
    return `${proto}//${u.host}`;
  } catch {
    return wsUrl.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
  }
}

export const useWsConfig = create<WsState>((set) => ({
  status: "disconnected",
  url: localStorage.getItem("cc-remote.ws.url") ?? DEFAULT_URL,
  token: localStorage.getItem("cc-remote.token"),
  connectionError: null,
  transientNotice: null,
  setTransientNotice: (n) => set({ transientNotice: n }),
  setUrl: (u) => {
    localStorage.setItem("cc-remote.ws.url", u);
    set({ url: u });
  },
  setToken: (t) => {
    if (t === null) localStorage.removeItem("cc-remote.token");
    else localStorage.setItem("cc-remote.token", t);
    // 换了 token = 用户重绑或续期了，清错误状态让重连流程跑起来
    set({ token: t, connectionError: null });
  },
  setConnectionError: (e) => set({ connectionError: e }),
}));

type FrameHandler = (f: Frame) => void;

/**
 * browser → daemon 控制帧类型（需要注入 targetDaemon）。
 * 其他帧（hello、ping、hello-ok）不注入。
 */
const CONTROL_FRAME_TYPES = new Set<Frame["t"]>([
  "attach",
  "detach",
  "spawn",
  "kill",
  "input",
  "resize",
  "session-list",
  "list-dirs",
  "list-tmux",
  "adopt",
  "force-kill",
  "list-history",
  "history-preview",
  "resume-history",
  "live-chat-tail",
  "paste-image",
  "resume-dead",
]);

/** ping 周期（ms）。 */
const HEARTBEAT_INTERVAL_MS = 25_000;
/** 心跳僵尸阈值：发了 ping 但 30s+ 没收到 pong → 视为半死连接，主动 close 触发重连。
 *  mobile 切网络 / VPN 漂移 / 蜂窝-WiFi 漫游时 TCP 静默死亡，浏览器 readyState 仍 OPEN，
 *  仅靠 OS keepalive 兜底要几分钟才会触发 onclose。watchdog 在 ping 周期内就能检测。 */
const HEARTBEAT_STALE_MS = 30_000;

class WsClient {
  private ws: WebSocket | null = null;
  private handlers = new Set<FrameHandler>();
  private statusListeners = new Set<(s: Status) => void>();
  private status: Status = "disconnected";
  private retry = 0;
  private retryTimer: number | null = null;
  private url: string | null = null;
  private token: string | null = null;
  private heartbeat: number | null = null;
  /** 最近一次发 ping 的 ts；watchdog 用来判断 pong 是否迟到。 */
  private lastPingAt = 0;
  /** 最近一次收 pong 的 ts；onmessage 收到 pong frame 时更新。 */
  private lastPongAt = 0;
  private connectSeq = 0;
  private ticketAbort: AbortController | null = null;
  /** 当 currentDaemon 为 null 时暂存待发帧，daemon 拉到后 flush。 */
  private pendingFrames: Frame[] = [];
  /** input 帧合并 buffer：sessionId → 累积原始字符串。rAF flush 时 b64 编码一次性发。 */
  private inputBuffers = new Map<string, string>();
  /** 同一 rAF tick 内已排过 flush，避免重复排。 */
  private inputFlushScheduled = false;

  configure(url: string, token: string | null) {
    if (this.url === url && this.token === token) return;
    this.url = url;
    this.token = token;
    // 换 token / URL = 假定用户做了恢复动作，清错误状态
    useWsConfig.getState().setConnectionError(null);
    this.retry = 0;
    if (this.retryTimer) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.reconnect();
  }

  on(handler: FrameHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  onStatus(listener: (s: Status) => void): () => void {
    listener(this.status);
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  send(frame: Frame) {
    // Inject targetDaemon into browser→daemon control frames (Phase 4).
    // Import lazily via module-level getter to avoid circular deps.
    let outFrame = frame;
    if (CONTROL_FRAME_TYPES.has(frame.t)) {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      const currentDaemon = getDaemonsStoreCurrentDaemon();
      if (currentDaemon === null) {
        // Daemon list not yet resolved: enqueue and return.
        this.pendingFrames.push(frame);
        return;
      }
      // Only inject if not already set
      if (!("targetDaemon" in frame) || !(frame as { targetDaemon?: string }).targetDaemon) {
        outFrame = { ...frame, targetDaemon: currentDaemon } as Frame;
      }
    }
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(encodeFrame(outFrame));
    } else {
      console.warn("[ws] dropped frame, socket not open:", outFrame.t);
    }
  }

  /**
   * 输入帧合并：按住 ⌫ / 粘贴 / 快速打字时每个字符都走 send() = 每字一个 WS 帧，
   * mobile 单字符 RTT 100-300ms × 30 字/秒触发 OS 自动重复 → 视觉上字符一个个挪。
   *
   * 改在 rAF（~16ms）窗口内积攒所有 input 字符 → 一帧发出去 → daemon 一次性写 PTY →
   * claude/codex 只重画一次。字节流意义不变（PTY 不在乎是 1 帧 30 字还是 30 帧各 1 字）。
   */
  sendInput(sessionId: string, data: string) {
    if (!data) return;
    const prev = this.inputBuffers.get(sessionId) ?? "";
    this.inputBuffers.set(sessionId, prev + data);
    if (this.inputFlushScheduled) return;
    this.inputFlushScheduled = true;
    const flush = () => {
      this.inputFlushScheduled = false;
      const snapshot = this.inputBuffers;
      this.inputBuffers = new Map();
      for (const [sid, raw] of snapshot) {
        if (!raw) continue;
        this.send({ t: "input", sessionId: sid, b64: b64utf8(raw) });
      }
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(flush);
    } else {
      // SSR / 无 rAF 环境 fallback
      window.setTimeout(flush, 16);
    }
  }

  /**
   * Flush pending frames that were enqueued while currentDaemon was null.
   * Called by useDaemons hook once daemon list resolves.
   */
  flushPending(daemonName: string) {
    const toSend = this.pendingFrames.splice(0);
    for (const frame of toSend) {
      const injected = { ...frame, targetDaemon: daemonName } as Frame;
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(encodeFrame(injected));
      } else {
        console.warn("[ws] dropped pending frame, socket not open:", injected.t);
      }
    }
  }

  private setStatus(s: Status) {
    if (this.status === s) return;
    this.status = s;
    for (const l of this.statusListeners) l(s);
  }

  private cancelInFlight() {
    this.connectSeq++;
    if (this.ticketAbort) {
      this.ticketAbort.abort();
      this.ticketAbort = null;
    }
    if (this.retryTimer) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.heartbeat) {
      window.clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private reconnect() {
    this.cancelInFlight();
    if (!this.url) {
      this.setStatus("disconnected");
      return;
    }
    // 本机 (ws://localhost) 不走 ticket；上云 (wss://) 必须先 POST /ws-ticket 换一次性 ticket
    const needsTicket = this.url.startsWith("wss:");
    if (needsTicket && !this.token) {
      // 没绑过设备 → 不连，引导用户去 /approve
      this.setStatus("disconnected");
      return;
    }
    this.setStatus("connecting");

    // 异步流程：先拿 ticket（如果需要），再 new WebSocket
    const seq = this.connectSeq;
    void this.openWithTicket(needsTicket, seq);
  }

  private async openWithTicket(needsTicket: boolean, seq: number) {
    if (!this.url) {
      this.setStatus("disconnected");
      return;
    }
    let fullUrl: string;
    if (needsTicket) {
      const token = this.token!;
      const origin = httpOriginFromWsUrl(this.url);
      const abort = new AbortController();
      this.ticketAbort = abort;
      try {
        const resp = await fetch(`${origin}/ws-ticket`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          signal: abort.signal,
        });
        if (seq !== this.connectSeq) return;
        this.ticketAbort = null;
        if (!resp.ok) {
          // 解 JSON body 看 error 字段。401 现在是 `{error: "<reason>"}`。
          // 致命错误 → 停重连让 UI 提示；可恢复错误 → 继续 backoff。
          let fatal: ConnectionErrorReason | null = null;
          try {
            const body = (await resp.json()) as { error?: string };
            fatal = mapErrorReason(body.error);
          } catch {
            // 旧格式或网络异常返回不是 JSON
          }
          console.warn("[ws] /ws-ticket failed:", resp.status, "fatal:", fatal);
          this.setStatus("disconnected");
          if (fatal) {
            useWsConfig.getState().setConnectionError(fatal);
            return; // 不重连
          }
          this.scheduleRetry();
          return;
        }
        const { ticket } = (await resp.json()) as { ticket: string; ttl: number };
        fullUrl =
          this.url + (this.url.includes("?") ? "&" : "?") + "ticket=" + encodeURIComponent(ticket);
      } catch (e) {
        if (seq !== this.connectSeq) return;
        this.ticketAbort = null;
        if (e instanceof DOMException && e.name === "AbortError") {
          this.setStatus("disconnected");
          return;
        }
        console.warn("[ws] /ws-ticket exception:", e);
        this.setStatus("disconnected");
        this.scheduleRetry();
        return;
      }
    } else {
      fullUrl = this.url;
    }

    if (seq !== this.connectSeq) return;
    const ws = new WebSocket(fullUrl);
    this.ws = ws;
    ws.onopen = () => {
      if (seq !== this.connectSeq || this.ws !== ws) {
        ws.close();
        return;
      }
      this.retry = 0;
      // 真正连上了才清 connection-stuck 状态（其他 fatal reason 由 setToken / configure 清）
      const cur = useWsConfig.getState().connectionError;
      if (cur === "connection-stuck") {
        useWsConfig.getState().setConnectionError(null);
      }
      // 4011 idle 自动重连成功 → 清 transient notice（成功了就不必再提醒"重连中"）
      if (useWsConfig.getState().transientNotice) {
        useWsConfig.getState().setTransientNotice(null);
      }
      this.setStatus("connected");
      // hello 帧 token 字段保留兼容；Worker 已不依赖（鉴权在 ticket 阶段完成）
      this.send({ t: "hello", role: "browser", token: this.token ?? "" });
      // 初始化 watchdog 状态：把 lastPong 视为"刚刚收到"，避免开局立刻判僵尸
      this.lastPingAt = Date.now();
      this.lastPongAt = Date.now();
      this.heartbeat = window.setInterval(() => {
        const now = Date.now();
        // watchdog：上次 ping 后还没收到 pong，且超过 HEARTBEAT_STALE_MS → 主动 close 触发重连
        if (this.lastPingAt > this.lastPongAt && now - this.lastPingAt > HEARTBEAT_STALE_MS) {
          console.warn(
            "[ws] heartbeat stale: no pong in",
            now - this.lastPingAt,
            "ms — force close to trigger reconnect",
          );
          try {
            ws.close(4012, "heartbeat-stale");
          } catch {
            // ignore
          }
          return; // onclose 接管 reconnect
        }
        this.lastPingAt = now;
        this.send({ t: "ping", ts: now });
      }, HEARTBEAT_INTERVAL_MS);
    };
    ws.onmessage = (ev) => {
      if (seq !== this.connectSeq || this.ws !== ws) return;
      try {
        const frame = decodeFrame(String(ev.data));
        if (frame.t === "pong") {
          this.lastPongAt = Date.now();
        }
        for (const h of this.handlers) h(frame);
      } catch (e) {
        console.error("[ws] decode error", e, ev.data);
      }
    };
    ws.onclose = (ev) => {
      if (seq !== this.connectSeq || this.ws !== ws) return;
      if (this.heartbeat) {
        window.clearInterval(this.heartbeat);
        this.heartbeat = null;
      }
      this.setStatus("disconnected");
      // 4001 = 服务端踢人（worker /__internal/kick 用这个 code）。
      // 当前 token 已被 device-revoke，重试也只会一直 401，停下来让 UI 提示。
      if (ev.code === 4001) {
        useWsConfig.getState().setConnectionError("kicked");
        return;
      }
      // 4011 = 服务端 (DO) 检测 browser idle > 30min 主动 close。
      // iOS Safari 后台 setInterval 节流 / JS 冻 → heartbeat 发不出去 → DO close 4011；
      // 用户切微信看一眼回来不应该被红横幅挡住。
      // 改成自动重连 + 顶部 toast 短提示（3s 自动消），无感恢复 attach 状态。
      if (ev.code === 4011) {
        useWsConfig.getState().setTransientNotice("空闲断开，自动重连中…");
        this.scheduleRetry();
        return;
      }
      // 连续多次失败但不是 401 / 4001 → server down 或网络问题。
      // 停下来让用户看到状态而不是无限 backoff 转圈（reviewer P1）。
      if (this.retry >= STUCK_THRESHOLD) {
        useWsConfig.getState().setConnectionError("connection-stuck");
        return;
      }
      this.scheduleRetry();
    };
    ws.onerror = () => {
      // close 会跟着触发
    };
  }

  private scheduleRetry() {
    if (this.retryTimer) return;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(this.retry, 6));
    this.retry++;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      this.reconnect();
    }, delay);
  }

  /** 给 retryConnection 用：重置计数 + 立刻重连（绕过 scheduleRetry 的 backoff）。 */
  forceReconnect() {
    this.retry = 0;
    this.reconnect();
  }

  /** 当前 WS 是否处于 OPEN 状态。visibility/online 事件用来决定要不要重连。 */
  isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  disconnect() {
    this.cancelInFlight();
    this.retry = 0;
    this.setStatus("disconnected");
  }
}

export const wsClient = new WsClient();

/**
 * Late-binding getter for currentDaemon from daemons store.
 * Uses a module-level function pointer set by useDaemons hook to avoid
 * circular imports (daemons.ts imports from ws.ts).
 *
 * Returns null if not yet initialized (triggers pending queue).
 */
let _getDaemonsCurrentDaemon: (() => string | null) | null = null;

export function registerDaemonsCurrentGetter(fn: () => string | null): void {
  _getDaemonsCurrentDaemon = fn;
}

function getDaemonsStoreCurrentDaemon(): string | null {
  if (!_getDaemonsCurrentDaemon) return null;
  return _getDaemonsCurrentDaemon();
}

/** 用户从 ConnectionErrorBanner 点「重试」时调用：清错误状态 + 重置 retry 计数 + 立刻重连。 */
export function retryConnection() {
  useWsConfig.getState().setConnectionError(null);
  wsClient.forceReconnect();
}

export function disconnectConnection() {
  useWsConfig.getState().setConnectionError(null);
  wsClient.disconnect();
}

/** Hook that subscribes to status changes. */
export function useConnectionStatus(): Status {
  const status = useWsConfig((s) => s.status);
  // 同步外部 wsClient 状态到 store
  if (typeof window !== "undefined" && !(window as any).__ccRemoteWsBound) {
    (window as any).__ccRemoteWsBound = true;
    wsClient.onStatus((s) => useWsConfig.setState({ status: s }));
    const { url, token } = useWsConfig.getState();
    wsClient.configure(url, token);
    // F.3: tab 从后台切回前台时主动触发一次重连尝试。
    // connection-stuck 时重置 retry 计数（等同用户点「重试」），其他断连状态也顺带 reconnect。
    const tryReconnectOnRecovery = () => {
      const { connectionError } = useWsConfig.getState();
      if (connectionError === "connection-stuck") {
        useWsConfig.getState().setConnectionError(null);
        wsClient.forceReconnect();
        return;
      }
      if (connectionError !== null) return;
      // 关键：只在 WS 真的不是 OPEN 才重连。iOS Safari 后台短切回（< 5min）WS 通常还活着，
      // 之前盲目 forceReconnect 会把好端端的 WS 关掉重新走 /ws-ticket + attach，
      // UI 闪 "connecting" 2-3s。守住 isOpen 后短切回基本秒回。
      if (wsClient.isOpen()) return;
      wsClient.forceReconnect();
    };
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      tryReconnectOnRecovery();
    });
    // 网络恢复事件：mobile 切 WiFi/蜂窝、VPN 上下线时浏览器会发 online。
    // 比 visibilitychange 覆盖更准——网络切换时 tab 通常是 visible（用户在看），
    // visibilitychange 不会触发，必须靠 online 主动响应。
    window.addEventListener("online", () => {
      console.info("[ws] window online — try reconnect");
      tryReconnectOnRecovery();
    });
  }
  return status;
}
