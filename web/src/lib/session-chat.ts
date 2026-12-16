/**
 * Session 级 chat store：
 * - 每个 sessionId 对应一个 ChatState，存储消息 + 任务快照 + 加载状态
 * - 事件驱动（6 个 trigger），无定时轮询
 * - 增量协议 + mtime 短路：daemon 返回 unchanged=true 时 0 流量
 * - 后台 / idle 时（document.hidden）跳过 refresh，不发网络请求
 */
import { create } from "zustand";
import type { Frame, HistoryFullMessage } from "@cc-remote/shared";
import { wsClient } from "./ws";

export interface TaskSnapshot {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "deleted";
  activeForm?: string;
  owner?: string;
}

interface ChatState {
  messages: HistoryFullMessage[];
  jsonlPath: string | null;
  lastIndex: number;
  currentTasks: TaskSnapshot[];
  loading: boolean;
  error: string | null;
  lastFetchAt: number;
}

interface SessionChatStore {
  cache: Map<string, ChatState>;
  refresh: (sessionId: string, opts?: { force?: boolean }) => void;
  reset: (sessionId: string) => void;
}

const MIN_INTERVAL_MS = 1500;
let frameHandlerInstalled = false;

function ensureFrameHandler() {
  if (frameHandlerInstalled) return;
  frameHandlerInstalled = true;
  wsClient.on((f: Frame) => {
    if (f.t !== "live-chat-result") return;
    useSessionChatStore.setState((s) => {
      const m = new Map(s.cache);
      const prev = m.get(f.sessionId);
      const baseline: ChatState = prev ?? {
        messages: [],
        jsonlPath: null,
        lastIndex: 0,
        currentTasks: [],
        loading: false,
        error: null,
        lastFetchAt: 0,
      };

      // unchanged: mtime 未变且已到末尾，消息不变；tasks 可能更新
      if (f.unchanged) {
        m.set(f.sessionId, {
          ...baseline,
          loading: false,
          error: null,
          currentTasks: f.currentTasks
            ? (f.currentTasks as TaskSnapshot[])
            : baseline.currentTasks,
        });
        return { cache: m };
      }

      if (!f.ok) {
        m.set(f.sessionId, {
          ...baseline,
          loading: false,
          error: f.reason ?? "未知错误",
        });
        return { cache: m };
      }

      const newMessages = f.messages ?? [];
      const appendFrom = f.appendFrom ?? 0;

      let nextMessages: HistoryFullMessage[];
      if (appendFrom === 0) {
        // 全量
        nextMessages = newMessages;
      } else if (appendFrom === baseline.lastIndex) {
        // 正常增量追加
        nextMessages = [...baseline.messages, ...newMessages];
      } else {
        // appendFrom 与 lastIndex 不匹配：有 gap，回退全量请求会在下次触发时修正
        console.warn("[session-chat] appendFrom mismatch", {
          appendFrom,
          lastIndex: baseline.lastIndex,
        });
        nextMessages = baseline.messages;
      }

      m.set(f.sessionId, {
        messages: nextMessages,
        jsonlPath: f.jsonlPath ?? baseline.jsonlPath,
        lastIndex: nextMessages.length,
        currentTasks: f.currentTasks
          ? (f.currentTasks as TaskSnapshot[])
          : baseline.currentTasks,
        loading: false,
        error: null,
        lastFetchAt: Date.now(),
      });
      return { cache: m };
    });
  });
}

export const useSessionChatStore = create<SessionChatStore>((set, get) => ({
  cache: new Map(),

  refresh: (sessionId, opts) => {
    ensureFrameHandler();

    // 后台 / tab 不可见时不发请求（非 force）
    if (!opts?.force && document.hidden) return;

    const entry = get().cache.get(sessionId);
    const now = Date.now();

    // 防抖：最小间隔内不重复发（非 force）
    if (entry && now - entry.lastFetchAt < MIN_INTERVAL_MS && !opts?.force) return;

    // force=true（手动 ↻ 刷新 / panel mount）走全量：sinceIndex=0 让 daemon 跳过
    // mtime shortcut + 客户端 appendFrom=0 整体替换 messages。
    // 避免之前 jsonl 路径切换 / appendFrom 不匹配时 UI 保留 stale 内容的 bug。
    const sinceIndex = opts?.force ? 0 : (entry?.lastIndex ?? 0);

    if (!entry) {
      // 首次：设置 loading=true
      set((s) => {
        const m = new Map(s.cache);
        m.set(sessionId, {
          messages: [],
          jsonlPath: null,
          lastIndex: 0,
          currentTasks: [],
          loading: true,
          error: null,
          lastFetchAt: now,
        });
        return { cache: m };
      });
    } else {
      // 已有缓存：更新 lastFetchAt（不重置消息）
      set((s) => {
        const m = new Map(s.cache);
        m.set(sessionId, { ...entry, lastFetchAt: now });
        return { cache: m };
      });
    }

    wsClient.send({ t: "live-chat-tail", sessionId, sinceIndex });
  },

  reset: (sessionId) =>
    set((s) => {
      const m = new Map(s.cache);
      m.delete(sessionId);
      return { cache: m };
    }),
}));

/** 取某 session 的 chat 状态（selector hook，Zustand 浅比对）。 */
export function useSessionChatState(sessionId: string): ChatState | undefined {
  return useSessionChatStore((s) => s.cache.get(sessionId));
}
