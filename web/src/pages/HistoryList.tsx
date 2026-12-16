/**
 * 历史会话列表页：拉取本机所有 claude/codex jsonl session、按 resumable 分流 CTA、
 * 展开看 ~5 条 user/assistant text preview、点继续聊触发 resume-history（fork / in-place）。
 *
 * 数据流：list-history → list-history-result；history-preview → history-preview-result；
 *         resume-history → resume-history-ok（跳新 session 终端）/ resume-history-fail（toast）。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import type {
  Frame,
  HistoryEntry,
  HistoryPreviewMessage,
  HistoryResumable,
  HistoryResumeMode,
} from "@cc-remote/shared";
import { useConnectionStatus, wsClient } from "../lib/ws";
import { useDaemonsStore } from "../lib/daemons";

type CliFilter = "all" | "claude" | "codex";

interface PreviewState {
  loading: boolean;
  messages: HistoryPreviewMessage[] | null;
  error: string | null;
}

interface ResumingState {
  id: string;
  cli: "claude" | "codex";
  mode: HistoryResumeMode;
}

// mtime 启发式：< 120s 视为"可能还在另一个终端跑"
const ACTIVE_WARN_MS = 120_000;

export function HistoryListPage() {
  const nav = useNavigate();
  const connStatus = useConnectionStatus();
  const currentDaemon = useDaemonsStore((s) => s.currentDaemon);
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [cliFilter, setCliFilter] = useState<CliFilter>("all");
  const [q, setQ] = useState("");
  const [expanded, setExpanded] = useState<Record<string, PreviewState>>({});
  const [resuming, setResuming] = useState<ResumingState | null>(null);
  const [pickMode, setPickMode] = useState<{
    id: string;
    cli: "claude" | "codex";
  } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // 自动清掉 toast
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  // 帧路由
  useEffect(() => {
    const handler = (f: Frame) => {
      if (f.t === "list-history-result") {
        setEntries(f.entries);
        setLoading(false);
      } else if (f.t === "history-preview-result") {
        const key = previewKey(f.cli, f.id);
        setExpanded((prev) => ({
          ...prev,
          [key]: { loading: false, messages: f.messages, error: null },
        }));
      } else if (f.t === "resume-history-ok") {
        setResuming(null);
        setPickMode(null);
        nav(`/s/${f.session.id}`);
      } else if (f.t === "resume-history-fail") {
        setResuming(null);
        setToast(`继续聊失败：${f.reason}`);
      }
    };
    return wsClient.on(handler);
  }, [nav]);

  // 连上后请求列表
  const refresh = useCallback(() => {
    if (connStatus !== "connected") return;
    setLoading(true);
    wsClient.send({ t: "list-history", cli: "all" });
  }, [connStatus]);

  useEffect(() => {
    if (connStatus !== "connected") return;
    setEntries([]);
    setExpanded({});
    refresh();
  }, [connStatus, refresh, currentDaemon]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return entries.filter((e) => {
      if (cliFilter !== "all" && e.cli !== cliFilter) return false;
      if (needle && !e.title.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [entries, cliFilter, q]);

  const counts = useMemo(() => {
    let claude = 0;
    let codex = 0;
    for (const e of entries) {
      if (e.cli === "claude") claude++;
      else if (e.cli === "codex") codex++;
    }
    return { all: entries.length, claude, codex };
  }, [entries]);

  function togglePreview(entry: HistoryEntry) {
    const key = previewKey(entry.cli, entry.id);
    const cur = expanded[key];
    if (cur) {
      // 折叠
      setExpanded((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      return;
    }
    // 展开 + 拉数据
    setExpanded((prev) => ({
      ...prev,
      [key]: { loading: true, messages: null, error: null },
    }));
    wsClient.send({ t: "history-preview", cli: entry.cli, id: entry.id });
  }

  function openModeModal(entry: HistoryEntry) {
    if (entry.resumable !== "ok") return;
    setPickMode({ id: entry.id, cli: entry.cli });
  }

  function confirmResume(mode: HistoryResumeMode) {
    if (!pickMode) return;
    setResuming({ id: pickMode.id, cli: pickMode.cli, mode });
    const cols = Math.max(80, Math.min(220, Math.floor((window.innerWidth - 80) / 8)));
    const rows = Math.max(20, Math.min(80, Math.floor((window.innerHeight - 200) / 18)));
    wsClient.send({
      t: "resume-history",
      cli: pickMode.cli,
      id: pickMode.id,
      mode,
      cols,
      rows,
    });
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-4">
      {/* 顶栏 */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="mr-2 text-lg font-medium text-zinc-200">历史会话</h2>
        <div className="flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-sm">
          <FilterTab
            active={cliFilter === "all"}
            onClick={() => setCliFilter("all")}
            label={`全部 (${counts.all})`}
          />
          <FilterTab
            active={cliFilter === "claude"}
            onClick={() => setCliFilter("claude")}
            label={`Claude (${counts.claude})`}
          />
          <FilterTab
            active={cliFilter === "codex"}
            onClick={() => setCliFilter("codex")}
            label={`Codex (${counts.codex})`}
          />
        </div>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜索标题..."
          className="min-h-10 flex-1 min-w-[180px] rounded border border-zinc-700 bg-zinc-900 px-3 py-2 text-base text-zinc-100 md:text-sm"
          autoComplete="off"
          spellCheck={false}
        />
        <button
          onClick={refresh}
          disabled={connStatus !== "connected" || loading}
          className="min-h-10 rounded border border-zinc-700 bg-zinc-900 px-4 py-1 text-sm text-zinc-300 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {loading ? "刷新中..." : "刷新"}
        </button>
      </div>

      {/* 状态空态 */}
      {connStatus !== "connected" && (
        <div className="rounded border border-amber-900 bg-amber-950/30 px-3 py-2 text-sm text-amber-200">
          未连接 daemon（{connStatus}），等连上后会自动拉取列表。
        </div>
      )}
      {connStatus === "connected" && loading && entries.length === 0 && (
        <div className="rounded border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-500">
          扫描历史 jsonl 中...
        </div>
      )}
      {connStatus === "connected" && !loading && filtered.length === 0 && entries.length > 0 && (
        <div className="rounded border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-500">
          没有匹配的会话。
        </div>
      )}
      {connStatus === "connected" && !loading && entries.length === 0 && (
        <div className="rounded border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-500">
          本机没有发现任何 claude/codex 历史 jsonl。
        </div>
      )}

      {/* 列表 */}
      <ul className="mt-2 space-y-2">
        {filtered.map((entry) => {
          const key = previewKey(entry.cli, entry.id);
          const preview = expanded[key];
          const isActive = Date.now() - entry.lastModified < ACTIVE_WARN_MS;
          const isResuming =
            resuming?.id === entry.id && resuming.cli === entry.cli;
          return (
            <li
              key={key}
              className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950"
            >
              <div className="flex flex-col gap-2 p-3 md:flex-row md:items-start md:gap-3 md:px-4 md:py-3">
                {/* row 1: status icon + title */}
                <div className="flex items-start gap-2 md:contents">
                  <StatusIcon resumable={entry.resumable} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span
                        className="line-clamp-2 break-words text-sm text-zinc-100 md:truncate md:line-clamp-none"
                        title={entry.title}
                      >
                        {entry.title || "(无标题)"}
                      </span>
                      {isActive && (
                        <span
                          className="shrink-0 rounded bg-amber-900/40 px-1.5 py-0.5 text-[10px] text-amber-300"
                          title="原 session jsonl 在 120s 内有更新，可能还在另一个终端跑"
                        >
                          ⚠ 可能仍在运行
                        </span>
                      )}
                    </div>
                    {/* row 2: secondary meta */}
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-zinc-500">
                      <CliBadge cli={entry.cli} />
                      <span>{formatAgo(entry.lastModified)}</span>
                      <span className="text-zinc-700">·</span>
                      <span
                        className="min-w-0 max-w-full truncate font-mono text-zinc-400"
                        title={entry.cwd ?? "(未知 cwd)"}
                      >
                        {shortenPath(entry.cwd)}
                      </span>
                    </div>
                  </div>
                </div>
                {/* row 3: actions (mobile = split row; desktop = inline right) */}
                <div className="flex items-center justify-between gap-2 md:shrink-0 md:justify-end">
                  <ResumeCTA
                    entry={entry}
                    resuming={isResuming}
                    onContinue={() => openModeModal(entry)}
                    onCopy={(text) => {
                      void navigator.clipboard.writeText(text);
                      setToast("已复制路径到剪贴板");
                    }}
                  />
                  <button
                    onClick={() => togglePreview(entry)}
                    className="min-h-10 rounded border border-zinc-700 bg-zinc-900 px-3 py-1 text-sm text-zinc-300 hover:bg-zinc-800 md:text-xs"
                    title="展开预览最近 ~5 条消息"
                  >
                    {preview ? "▲ 收起" : "▼ 预览"}
                  </button>
                </div>
              </div>

              {/* 展开预览 */}
              {preview && (
                <div className="border-t border-zinc-800 bg-zinc-900/40 px-4 py-3">
                  {preview.loading && (
                    <div className="text-xs text-zinc-500">加载预览中...</div>
                  )}
                  {!preview.loading && preview.error && (
                    <div className="text-xs text-red-400">
                      预览失败：{preview.error}
                    </div>
                  )}
                  {!preview.loading &&
                    preview.messages &&
                    preview.messages.length === 0 && (
                      <div className="text-xs text-zinc-500">
                        没有可显示的 user/assistant 文本（可能全是 tool_use / 图片）。
                      </div>
                    )}
                  {!preview.loading &&
                    preview.messages &&
                    preview.messages.length > 0 && (
                      <ul className="space-y-2">
                        {preview.messages.map((m, i) => (
                          <PreviewBubble key={i} message={m} />
                        ))}
                      </ul>
                    )}
                </div>
              )}

              {/* 选 mode 的 mini panel（inline，不用 portal） */}
              {pickMode?.id === entry.id && pickMode.cli === entry.cli && (
                <ModePicker
                  busy={!!resuming}
                  onConfirm={confirmResume}
                  onCancel={() => setPickMode(null)}
                />
              )}
            </li>
          );
        })}
      </ul>

      {/* toast */}
      {toast && (
        <div className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm text-zinc-100 shadow-lg">
          {toast}
        </div>
      )}
    </div>
  );
}

// ----- 子组件 -----

function FilterTab({
  active,
  onClick,
  label,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      onClick={onClick}
      className={
        "min-h-10 rounded px-3 py-1 " +
        (active
          ? "bg-zinc-700 text-zinc-100"
          : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200")
      }
    >
      {label}
    </button>
  );
}

function CliBadge({ cli }: { cli: "claude" | "codex" }) {
  const styles =
    cli === "claude"
      ? "border-emerald-800 bg-emerald-950/50 text-emerald-300"
      : "border-sky-800 bg-sky-950/50 text-sky-300";
  return (
    <span
      className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] uppercase tracking-wide ${styles}`}
    >
      {cli}
    </span>
  );
}

function StatusIcon({ resumable }: { resumable: HistoryResumable }) {
  const map: Record<HistoryResumable, { ch: string; cls: string; hint: string }> =
    {
      ok: { ch: "✓", cls: "text-emerald-400", hint: "可继续聊" },
      needsAllowedDir: {
        ch: "⚠",
        cls: "text-amber-400",
        hint: "cwd 不在 allowed_dirs 白名单中",
      },
      cwdMissing: {
        ch: "🚫",
        cls: "text-red-400",
        hint: "原 cwd 已不存在",
      },
      unknownCwd: {
        ch: "?",
        cls: "text-zinc-500",
        hint: "未能解析出 cwd",
      },
    };
  const { ch, cls, hint } = map[resumable];
  return (
    <span
      className={`mt-0.5 inline-block w-4 shrink-0 text-center text-base leading-none ${cls}`}
      title={hint}
    >
      {ch}
    </span>
  );
}

function ResumeCTA({
  entry,
  resuming,
  onContinue,
  onCopy,
}: {
  entry: HistoryEntry;
  resuming: boolean;
  onContinue: () => void;
  onCopy: (text: string) => void;
}) {
  if (entry.resumable === "ok") {
    return (
      <button
        onClick={onContinue}
        disabled={resuming}
        className="min-h-11 rounded bg-emerald-600 px-4 py-1 text-sm font-medium text-zinc-50 hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:py-1 md:text-xs"
      >
        {resuming ? "处理中..." : "继续聊"}
      </button>
    );
  }
  if (entry.resumable === "needsAllowedDir") {
    return (
      <button
        onClick={() => entry.cwd && onCopy(entry.cwd)}
        className="min-h-11 rounded border border-amber-800 bg-amber-950/40 px-4 py-1 text-sm text-amber-200 hover:bg-amber-950/70 md:min-h-0 md:text-xs"
        title={`请在 ~/.cc-remote/config 把此路径加入 allowed_dirs，再重启 daemon：\n${entry.cwd ?? ""}`}
      >
        加入白名单（复制路径）
      </button>
    );
  }
  if (entry.resumable === "cwdMissing") {
    return (
      <button
        disabled
        className="min-h-11 cursor-not-allowed rounded border border-zinc-800 bg-zinc-900 px-4 py-1 text-sm text-zinc-500 md:min-h-0 md:text-xs"
        title={`原 cwd 已删除：${entry.cwd ?? "(unknown)"}`}
      >
        无法继续聊
      </button>
    );
  }
  return (
    <button
      disabled
      className="min-h-11 cursor-not-allowed rounded border border-zinc-800 bg-zinc-900 px-4 py-1 text-sm text-zinc-500 md:min-h-0 md:text-xs"
      title="未能从 jsonl 解出 cwd"
    >
      无法继续聊
    </button>
  );
}

function ModePicker({
  busy,
  onConfirm,
  onCancel,
}: {
  busy: boolean;
  onConfirm: (mode: HistoryResumeMode) => void;
  onCancel: () => void;
}) {
  const [mode, setMode] = useState<HistoryResumeMode>("fork");
  return (
    <>
      {/* 移动端遮罩：点击关闭 */}
      <div
        className="fixed inset-0 z-40 bg-black/50 md:hidden"
        onClick={() => !busy && onCancel()}
        aria-hidden
      />
      <div
        className={
          // 移动端：fixed bottom sheet；桌面：恢复内嵌 inline panel
          "fixed inset-x-0 bottom-0 z-50 rounded-t-2xl bg-zinc-900 p-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] shadow-2xl " +
          "md:static md:inset-auto md:bottom-auto md:rounded-none md:border-t md:border-emerald-900 md:bg-emerald-950/20 md:p-3 md:shadow-none md:pb-3"
        }
        role="dialog"
        aria-modal="true"
      >
        {/* grab handle（仅移动端可见） */}
        <div className="mx-auto mb-3 h-1 w-12 rounded-full bg-zinc-700 md:hidden" />
        <div className="mb-3 text-sm text-zinc-300 md:mb-2 md:text-xs">
          选择 resume 模式：
        </div>
        <label className="mb-2 flex min-h-11 cursor-pointer items-start gap-3 rounded-md p-2 text-zinc-200 hover:bg-zinc-800/40 md:mb-1 md:min-h-0 md:p-0 md:hover:bg-transparent">
          <input
            type="radio"
            name="resume-mode"
            checked={mode === "fork"}
            onChange={() => setMode("fork")}
            className="mt-1 h-4 w-4 accent-emerald-500"
          />
          <span className="min-w-0 flex-1">
            <span className="font-medium">fork</span>
            <span className="ml-2 rounded bg-emerald-900/60 px-1.5 py-0.5 text-[10px] text-emerald-200">
              推荐
            </span>
            <div className="mt-0.5 text-xs text-zinc-400">
              派生新 session 继续聊，原 thread 完全不变（不会跟原终端写竞争）。
            </div>
          </span>
        </label>
        <label className="mb-3 flex min-h-11 cursor-pointer items-start gap-3 rounded-md p-2 text-zinc-200 hover:bg-zinc-800/40 md:mb-2 md:min-h-0 md:p-0 md:hover:bg-transparent">
          <input
            type="radio"
            name="resume-mode"
            checked={mode === "in-place"}
            onChange={() => setMode("in-place")}
            className="mt-1 h-4 w-4 accent-emerald-500"
          />
          <span className="min-w-0 flex-1">
            <span className="font-medium">in-place</span>
            <div className="mt-0.5 text-xs text-zinc-400">
              直接续在原 jsonl 上写，如果另一个终端还在跑会产生 race 风险。
            </div>
          </span>
        </label>
        <div className="mt-2 flex gap-2">
          <button
            onClick={() => onConfirm(mode)}
            disabled={busy}
            className="min-h-11 flex-1 rounded bg-emerald-600 px-4 py-2 text-sm font-medium text-zinc-50 hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:flex-none md:py-1 md:text-xs"
          >
            {busy ? "处理中..." : "确认"}
          </button>
          <button
            onClick={onCancel}
            disabled={busy}
            className="min-h-11 flex-1 rounded border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm text-zinc-300 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:flex-none md:py-1 md:text-xs"
          >
            取消
          </button>
        </div>
      </div>
    </>
  );
}

function PreviewBubble({ message }: { message: HistoryPreviewMessage }) {
  const isUser = message.role === "user";
  const text = (message.text ?? "").trim();
  const snippet = text.length > 200 ? text.slice(0, 200) + "…" : text;
  return (
    <li className="flex items-start gap-2 text-xs">
      <span
        className={
          "mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide " +
          (isUser
            ? "bg-sky-950/60 text-sky-300"
            : "bg-emerald-950/60 text-emerald-300")
        }
      >
        {message.role}
      </span>
      <pre className="m-0 flex-1 whitespace-pre-wrap break-words font-sans text-zinc-200">
        {snippet || "(空)"}
      </pre>
    </li>
  );
}

// ----- 纯工具函数 -----

function previewKey(cli: "claude" | "codex", id: string): string {
  return `${cli}:${id}`;
}

function shortenPath(p: string | null): string {
  if (!p) return "(未知 cwd)";
  const home = "/Users/";
  if (p.startsWith(home)) {
    const rest = p.slice(home.length);
    const idx = rest.indexOf("/");
    if (idx >= 0) return "~/" + rest.slice(idx + 1);
    return "~/" + rest;
  }
  return p;
}

function formatAgo(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
