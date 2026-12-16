/**
 * 完整对话面板：脱离 xterm 看当前活会话的全量 chat 流。
 *
 * 为什么单独做：xterm TUI（claude / codex）会 clear+redraw 长输出，
 * 浏览器 scrollback 留下来的是被截断的中间态。这里直接读 jsonl，呈现纯文本流，
 * 可以自由滚动看历史。
 *
 * 数据来源：session-chat store（事件驱动，无轮询，后台零流量）。
 * 面板 mount 时触发一次强制刷新（Trigger 5）。
 * 「↻ 刷新」按钮触发强制刷新（Trigger 6）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { HistoryFullMessage } from "@cc-remote/shared";
import { useSessionChatStore, useSessionChatState } from "../lib/session-chat";

/** 用户手动滚离底部多少像素后不再 auto-scroll。 */
const AUTOSCROLL_THRESHOLD_PX = 80;

export interface LiveChatPanelProps {
  sessionId: string;
  onClose: () => void;
}

export function LiveChatPanel({ sessionId, onClose }: LiveChatPanelProps) {
  const state = useSessionChatState(sessionId);
  const loading = state?.loading ?? true;
  const messages = state?.messages ?? [];
  const jsonlPath = state?.jsonlPath ?? null;
  const error = state?.error ?? null;
  const currentTasks = state?.currentTasks ?? [];

  const [tasksOpen, setTasksOpen] = useState(true);

  const scrollRef = useRef<HTMLDivElement>(null);
  // 用户是否「贴底」状态。每次新数据来了只在贴底时 auto-scroll。
  const stickyBottomRef = useRef(true);
  // 上次消息数量。新消息增加才尝试 auto-scroll，避免 re-render 强行拽。
  const prevCountRef = useRef(0);

  // Trigger 5：panel mount 时强制刷新
  useEffect(() => {
    useSessionChatStore.getState().refresh(sessionId, { force: true });
  }, [sessionId]);

  // 监听滚动，更新 stickyBottom 状态
  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickyBottomRef.current = distance < AUTOSCROLL_THRESHOLD_PX;
  }

  // 新消息到 + 用户贴底 → 滚到底
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const grew = messages.length > prevCountRef.current;
    prevCountRef.current = messages.length;
    if (grew && stickyBottomRef.current) {
      requestAnimationFrame(() => {
        el.scrollTop = el.scrollHeight;
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length]);

  // 首次加载完成后默认贴底
  useEffect(() => {
    if (!loading && messages.length > 0) {
      const el = scrollRef.current;
      if (el && stickyBottomRef.current) {
        requestAnimationFrame(() => {
          el.scrollTop = el.scrollHeight;
        });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading]);

  const headerSubtitle = useMemo(() => {
    if (loading) return "加载中...";
    if (error) return "未找到对应 jsonl";
    if (jsonlPath) {
      const short = jsonlPath.replace(/^\/Users\/[^/]+/, "~");
      return short;
    }
    return "";
  }, [loading, error, jsonlPath]);

  return (
    <>
      {/* 遮罩：点击关闭；touch-none 防止滚动穿透 */}
      <div
        className="fixed inset-0 z-40 bg-black/60 touch-none"
        onClick={onClose}
        aria-hidden
      />
      {/*
        移动端：从底部弹出的 sheet，占屏 85vh；
        桌面端：右侧 600px 抽屉，从右滑入（用户可同时看终端）。
      */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="完整对话"
        className={
          "fixed z-50 flex flex-col bg-zinc-950 text-zinc-100 shadow-2xl " +
          // 移动：bottom sheet
          "inset-x-0 bottom-0 max-h-[85vh] rounded-t-2xl border-t border-zinc-800 " +
          // 桌面：右侧抽屉（覆盖移动端的 bottom 定位）
          "md:inset-y-0 md:right-0 md:left-auto md:bottom-auto md:max-h-none md:w-[600px] md:max-w-[100vw] md:rounded-none md:border-l md:border-t-0 md:border-zinc-800"
        }
      >
        {/* grab handle（仅移动端可见） */}
        <div className="mx-auto mt-2 mb-1 h-1 w-12 shrink-0 rounded-full bg-zinc-700 md:hidden" />

        {/* 顶部栏 */}
        <div className="flex shrink-0 items-start justify-between gap-2 border-b border-zinc-800 px-4 py-3 pt-[calc(env(safe-area-inset-top)+0.75rem)] md:pt-3">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-zinc-100">完整对话</div>
            <div
              className="mt-0.5 truncate font-mono text-xs text-zinc-500"
              title={jsonlPath ?? ""}
            >
              {headerSubtitle}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {/* Trigger 6: 刷新按钮 */}
            <button
              onClick={() =>
                useSessionChatStore.getState().refresh(sessionId, { force: true })
              }
              className="min-h-9 rounded border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-800 active:bg-zinc-800"
              title="刷新"
            >
              ↻ 刷新
            </button>
            <button
              onClick={onClose}
              className="min-h-9 min-w-9 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-base leading-none text-zinc-300 hover:bg-zinc-800 active:bg-zinc-800"
              aria-label="关闭"
              title="关闭"
            >
              ×
            </button>
          </div>
        </div>

        {/* 内容区；overscroll-contain 防止滚动穿透到后面的终端 */}
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="flex-1 overflow-y-auto overscroll-contain px-4 py-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)]"
        >
          {/* 任务列表（collapsible） */}
          {currentTasks.length > 0 && (
            <div className="mb-3 rounded border border-zinc-800 bg-zinc-900/40">
              <button
                type="button"
                onClick={() => setTasksOpen((v) => !v)}
                className="flex w-full items-center justify-between px-3 py-2 text-left text-xs text-zinc-300 hover:bg-zinc-900"
                aria-expanded={tasksOpen}
              >
                <span className="flex items-center gap-2">
                  <span>📋 当前任务</span>
                  <span className="text-zinc-500">
                    (
                    {currentTasks.filter((t) => t.status === "in_progress").length}{" "}
                    in_progress · {currentTasks.length} total)
                  </span>
                </span>
                <span className="text-zinc-500">{tasksOpen ? "▴" : "▾"}</span>
              </button>
              {tasksOpen && (
                <ul className="space-y-1 border-t border-zinc-800 px-3 py-2">
                  {currentTasks.map((t) => (
                    <li key={t.id} className="flex items-start gap-2 text-xs">
                      <span className="mt-0.5 shrink-0">
                        {t.status === "completed"
                          ? "✓"
                          : t.status === "in_progress"
                            ? "⏳"
                            : "○"}
                      </span>
                      <span
                        className={
                          t.status === "completed"
                            ? "text-zinc-500 line-through"
                            : t.status === "in_progress"
                              ? "text-amber-200"
                              : "text-zinc-400"
                        }
                      >
                        {t.content}
                        {t.owner && (
                          <span className="ml-1 text-zinc-500">· {t.owner}</span>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {loading && (
            <div className="text-sm text-zinc-500">扫描 jsonl 中...</div>
          )}
          {!loading && error && (
            <div className="rounded border border-amber-900 bg-amber-950/30 p-3 text-sm text-amber-200">
              <div className="mb-1 font-medium">未找到对应 jsonl</div>
              <div className="text-xs text-amber-300/80">{error}</div>
              <div className="mt-2 text-xs text-zinc-400">
                可能原因：该 session 不是 claude/codex 起的，或 cwd 编码歧义。
              </div>
            </div>
          )}
          {!loading && !error && messages.length === 0 && (
            <div className="text-sm text-zinc-500">
              jsonl 里还没有 user/assistant 文本消息。
            </div>
          )}
          {!loading && !error && messages.length > 0 && (
            <ul className="space-y-3">
              {messages.map((m, i) => (
                <ChatMessage key={i} index={i} message={m} />
              ))}
            </ul>
          )}
        </div>
      </div>
    </>
  );
}

function ChatMessage({
  index,
  message,
}: {
  index: number;
  message: HistoryFullMessage;
}) {
  const role = message.role;
  const roleStyle =
    role === "user"
      ? "bg-emerald-950/60 text-emerald-300 border-emerald-800"
      : role === "assistant"
        ? "bg-sky-950/60 text-sky-300 border-sky-800"
        : "bg-zinc-900 text-zinc-400 border-zinc-700";
  return (
    <li className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span
          className={`shrink-0 rounded border px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide ${roleStyle}`}
        >
          {role}
        </span>
        <span className="text-[10px] text-zinc-600">
          #{index + 1}
          {message.ts ? " · " + formatTime(message.ts) : ""}
          {message.text.length > 2000 ? " · " + message.text.length + " 字" : ""}
        </span>
      </div>
      <pre className="m-0 whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-zinc-200">
        {message.text}
      </pre>
    </li>
  );
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}
