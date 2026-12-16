import { useEffect, useMemo, useRef, useState } from "react";
import type { Frame, SpawnOptions } from "@cc-remote/shared";
import { useConnectionStatus, wsClient } from "../lib/ws";

// claude / codex 的 permission/sandbox/approval 枚举与 SpawnOptionsSchema 同步
const CLAUDE_PERMISSION_MODES = [
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
  "auto",
  "dontAsk",
] as const;
type ClaudePermMode = (typeof CLAUDE_PERMISSION_MODES)[number];

const CODEX_SANDBOX_MODES = [
  "read-only",
  "workspace-write",
  "danger-full-access",
] as const;
type CodexSandbox = (typeof CODEX_SANDBOX_MODES)[number];

const CODEX_APPROVAL_POLICIES = [
  "untrusted",
  "on-failure",
  "on-request",
  "never",
] as const;
type CodexApproval = (typeof CODEX_APPROVAL_POLICIES)[number];

type DirItem = {
  path: string;
  label: string;
  root: string;
  kind?: string[];
};

// 判断当前是否手机端（< md 断点）。用 matchMedia 避免 SSR 风险。
function useIsMobile() {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return window.matchMedia("(max-width: 767px)").matches;
  });
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 767px)");
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);
  return isMobile;
}

export function SpawnForm() {
  const [cli, setCli] = useState<"claude" | "codex">("claude");
  const [cwd, setCwd] = useState("");
  const [alias, setAlias] = useState("");
  const [busy, setBusy] = useState(false);
  // ---- 高级启动选项（默认空 = 用 CLI 默认行为，与旧行为一致） ----
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [permissionMode, setPermissionMode] = useState<ClaudePermMode | "">("");
  const [dangerouslySkipPerm, setDangerouslySkipPerm] = useState(false);
  const [model, setModel] = useState("");
  const [codexSandbox, setCodexSandbox] = useState<CodexSandbox | "">("");
  const [codexApproval, setCodexApproval] = useState<CodexApproval | "">("");
  const [codexBypass, setCodexBypass] = useState(false);
  const [dirs, setDirs] = useState<DirItem[]>([]);
  const [loadingDirs, setLoadingDirs] = useState(false);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const mobileSearchRef = useRef<HTMLInputElement>(null);
  const connStatus = useConnectionStatus();
  const isMobile = useIsMobile();

  // 监听 list-dirs-result
  useEffect(() => {
    const handler = (f: Frame) => {
      if (f.t === "list-dirs-result") {
        setDirs(f.dirs);
        setLoadingDirs(false);
      }
    };
    return wsClient.on(handler);
  }, []);

  // 连上后再发 list-dirs（避开首次 connecting 时被丢帧）
  useEffect(() => {
    if (connStatus === "connected") {
      setLoadingDirs(true);
      wsClient.send({ t: "list-dirs" });
    } else if (connStatus === "disconnected") {
      setLoadingDirs(false);
    }
  }, [connStatus]);

  // 点外面关下拉（仅桌面下拉模式）
  useEffect(() => {
    if (isMobile) return;
    const onClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onClick);
    return () => window.removeEventListener("mousedown", onClick);
  }, [isMobile]);

  // 移动端全屏打开时，禁止 body 滚动 + autofocus 搜索框
  useEffect(() => {
    if (isMobile && open) {
      const prev = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      // 延迟聚焦保证元素挂上
      const t = setTimeout(() => mobileSearchRef.current?.focus(), 0);
      return () => {
        document.body.style.overflow = prev;
        clearTimeout(t);
      };
    }
  }, [isMobile, open]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return dirs.slice(0, 50);
    return dirs
      .filter((d) => d.label.toLowerCase().includes(q) || d.path.toLowerCase().includes(q))
      .slice(0, 50);
  }, [dirs, search]);

  // 过滤变化时重置高亮到顶
  useEffect(() => {
    setHighlight(0);
  }, [search, dirs]);

  // 高亮变化时滚动到可视区
  useEffect(() => {
    const el = itemRefs.current[highlight];
    if (el && open) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [highlight, open]);

  function pick(d: DirItem) {
    setCwd(d.path);
    setSearch("");
    setOpen(false);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // 桌面键盘 nav；移动端虚拟键盘行为不一致，不依赖
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      setHighlight((h) => Math.min(filtered.length - 1, h + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      setHighlight((h) => Math.max(0, h - 1));
    } else if (e.key === "PageDown") {
      e.preventDefault();
      setHighlight((h) => Math.min(filtered.length - 1, h + 10));
    } else if (e.key === "PageUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(0, h - 10));
    } else if (e.key === "Home" && open) {
      e.preventDefault();
      setHighlight(0);
    } else if (e.key === "End" && open) {
      e.preventDefault();
      setHighlight(filtered.length - 1);
    } else if (e.key === "Enter") {
      if (open && filtered.length > 0 && filtered[highlight]) {
        e.preventDefault();
        pick(filtered[highlight]!);
      }
      // else: let form submit
    } else if (e.key === "Escape") {
      if (open) {
        e.preventDefault();
        setOpen(false);
      }
    } else if (e.key === "Tab") {
      // Tab 也算确认（更接近 shell 补全直觉）
      if (open && filtered.length > 0 && filtered[highlight]) {
        e.preventDefault();
        pick(filtered[highlight]!);
      }
    }
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!cwd.trim()) return;
    setBusy(true);
    // 用合理的初始尺寸 spawn，避免 PTY 起来时用 100x30 默认值导致 TUI 后续 resize 重画错乱
    const cols = Math.max(80, Math.min(220, Math.floor((window.innerWidth - 80) / 8)));
    const rows = Math.max(20, Math.min(80, Math.floor((window.innerHeight - 200) / 18)));
    // 收口 options：只把"非默认/非空"的字段塞进去，全空则不发 options（保持向后兼容）
    const options: SpawnOptions = {};
    if (cli === "claude") {
      if (permissionMode) options.permissionMode = permissionMode;
      if (dangerouslySkipPerm) options.dangerouslySkipPermissions = true;
      if (model.trim()) options.model = model.trim();
    } else {
      if (model.trim()) options.model = model.trim();
      if (codexSandbox) options.codexSandbox = codexSandbox;
      if (codexApproval) options.codexAskForApproval = codexApproval;
      if (codexBypass) options.codexDangerouslyBypass = true;
    }
    const hasAnyOption = Object.keys(options).length > 0;
    wsClient.send({
      t: "spawn",
      cli,
      cwd: cwd.trim(),
      alias: alias.trim() || undefined,
      cols,
      rows,
      ...(hasAnyOption ? { options } : {}),
    });
    setTimeout(() => setBusy(false), 500);
  }

  function refresh() {
    if (connStatus !== "connected") return;
    setLoadingDirs(true);
    wsClient.send({ t: "list-dirs" });
  }

  // 共享的目录列表项渲染
  const renderDirList = (variant: "desktop" | "mobile") => {
    const itemBaseDesktop =
      "flex w-full items-center justify-between gap-3 border-b border-zinc-800 px-3 py-2 text-left last:border-b-0";
    const itemBaseMobile =
      "flex w-full items-center justify-between gap-3 border-b border-zinc-800 px-4 py-3 text-left last:border-b-0 min-h-12 active:bg-zinc-800";
    const itemBase = variant === "mobile" ? itemBaseMobile : itemBaseDesktop;

    return (
      <>
        {loadingDirs && (
          <div className="px-3 py-2 text-xs text-zinc-500">扫描中...</div>
        )}
        {!loadingDirs && dirs.length === 0 && (
          <div className="px-3 py-2 text-sm text-zinc-500">
            白名单根目录里没扫到任何子目录。
            <button
              type="button"
              onClick={refresh}
              className="ml-2 min-h-11 text-emerald-400 hover:underline"
            >
              重试
            </button>
          </div>
        )}
        {!loadingDirs && dirs.length > 0 && filtered.length === 0 && (
          <div className="px-3 py-2 text-sm text-zinc-500">无匹配。</div>
        )}
        {filtered.map((d, i) => (
          <button
            key={d.path}
            id={`cwd-opt-${i}`}
            ref={(el) => {
              if (variant === "desktop") itemRefs.current[i] = el;
            }}
            type="button"
            role="option"
            aria-selected={i === highlight}
            onMouseEnter={() => variant === "desktop" && setHighlight(i)}
            onMouseDown={(e) => {
              // 桌面用 mouseDown 避免 input blur 先关闭
              if (variant === "desktop") {
                e.preventDefault();
                pick(d);
              }
            }}
            onClick={() => {
              if (variant === "mobile") pick(d);
            }}
            className={
              itemBase +
              " " +
              (variant === "desktop" && i === highlight
                ? "bg-zinc-800 text-zinc-50"
                : "text-zinc-100 hover:bg-zinc-800/70")
            }
          >
            <span className="truncate">{d.label}</span>
            <span className="shrink-0 text-xs text-zinc-500">
              {d.kind?.map((k) => (
                <span
                  key={k}
                  className="ml-1 inline-block rounded bg-zinc-700/60 px-1.5 py-0.5"
                >
                  {k}
                </span>
              ))}
            </span>
          </button>
        ))}
      </>
    );
  };

  return (
    <>
      <form
        onSubmit={onSubmit}
        className="flex flex-col gap-2 text-base md:flex-row md:flex-wrap md:items-start md:text-sm"
      >
        <select
          value={cli}
          onChange={(e) => setCli(e.target.value as "claude" | "codex")}
          className="min-h-11 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-base text-zinc-100 md:min-h-0 md:text-sm"
        >
          <option value="claude">claude</option>
          <option value="codex">codex</option>
        </select>

        <div ref={wrapRef} className="relative w-full md:min-w-[260px] md:flex-1">
          <input
            value={cwd}
            onChange={(e) => {
              setCwd(e.target.value);
              setSearch(e.target.value);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onKeyDown={onKeyDown}
            placeholder={
              loadingDirs ? "扫描白名单目录中..." : "搜索或输入完整路径"
            }
            className="min-h-11 w-full rounded border border-zinc-700 bg-zinc-900 px-3 py-2 text-base text-zinc-100 md:min-h-0 md:px-2 md:py-1 md:text-sm"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            role="combobox"
            aria-expanded={open}
            aria-controls="cwd-listbox"
            aria-activedescendant={open && filtered[highlight] ? `cwd-opt-${highlight}` : undefined}
            readOnly={isMobile}
          />
          {/* 桌面下拉 */}
          {open && !isMobile && (
            <div
              ref={listRef}
              id="cwd-listbox"
              role="listbox"
              className="absolute z-20 mt-1 max-h-[60vh] w-full overflow-auto rounded border border-zinc-700 bg-zinc-900 shadow-xl"
            >
              {renderDirList("desktop")}
              {!loadingDirs && dirs.length > 0 && (
                <div className="sticky bottom-0 flex items-center justify-between border-t border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-500">
                  <span>
                    显示 {filtered.length} / {dirs.length}
                  </span>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={refresh}
                    className="text-emerald-400 hover:underline"
                  >
                    重新扫描
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        <input
          value={alias}
          onChange={(e) => setAlias(e.target.value)}
          placeholder="alias (可选)"
          className="min-h-11 w-full rounded border border-zinc-700 bg-zinc-900 px-3 py-2 text-base text-zinc-100 md:min-h-0 md:w-32 md:px-2 md:py-1 md:text-sm"
        />
        <button
          type="submit"
          disabled={busy || !cwd.trim()}
          className="min-h-11 w-full rounded bg-emerald-600 px-3 py-2 text-base text-zinc-100 hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:w-auto md:py-1 md:text-sm"
        >
          新会话
        </button>

        {/* ---- 高级（可选）启动选项 ---- */}
        <div className="w-full">
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="min-h-11 text-xs text-zinc-400 hover:text-zinc-200 md:min-h-0"
            aria-expanded={advancedOpen}
          >
            {advancedOpen ? "▾" : "▸"} 高级（可选）
          </button>
          {advancedOpen && (
            <div className="mt-2 flex flex-col gap-3 rounded border border-zinc-800 bg-zinc-900/50 p-3 text-sm">
              {cli === "claude" && (
                <>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-zinc-400">
                      Permission mode (<code>--permission-mode</code>)
                    </span>
                    <select
                      value={permissionMode}
                      onChange={(e) =>
                        setPermissionMode(
                          e.target.value as ClaudePermMode | "",
                        )
                      }
                      className="min-h-11 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-base text-zinc-100 md:min-h-0 md:text-sm"
                    >
                      <option value="">(默认)</option>
                      {CLAUDE_PERMISSION_MODES.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-zinc-400">
                      Model (<code>--model</code>，自由输入，例如 <code>sonnet</code> / <code>opus</code>)
                    </span>
                    <input
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="留空 = CLI 默认"
                      className="min-h-11 rounded border border-zinc-700 bg-zinc-900 px-3 py-2 text-base text-zinc-100 md:min-h-0 md:px-2 md:py-1 md:text-sm"
                      autoComplete="off"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                  </label>
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={dangerouslySkipPerm}
                      onChange={(e) => setDangerouslySkipPerm(e.target.checked)}
                      className="mt-1"
                    />
                    <span className="flex-1">
                      <span className="text-amber-400">
                        跳过所有权限检查 (<code>--dangerously-skip-permissions</code>)
                      </span>
                      <span className="block text-xs text-zinc-500">
                        危险：仅限受信沙箱环境使用，启用后 Claude 不会再就工具调用询问你。
                      </span>
                    </span>
                  </label>
                </>
              )}

              {cli === "codex" && (
                <>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-zinc-400">
                      Model (<code>--model</code>，自由输入)
                    </span>
                    <input
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="留空 = CLI 默认"
                      className="min-h-11 rounded border border-zinc-700 bg-zinc-900 px-3 py-2 text-base text-zinc-100 md:min-h-0 md:px-2 md:py-1 md:text-sm"
                      autoComplete="off"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-zinc-400">
                      Sandbox (<code>--sandbox</code>)
                    </span>
                    <select
                      value={codexSandbox}
                      onChange={(e) =>
                        setCodexSandbox(e.target.value as CodexSandbox | "")
                      }
                      className="min-h-11 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-base text-zinc-100 md:min-h-0 md:text-sm"
                    >
                      <option value="">(默认)</option>
                      {CODEX_SANDBOX_MODES.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-zinc-400">
                      Approval policy (<code>--ask-for-approval</code>)
                    </span>
                    <select
                      value={codexApproval}
                      onChange={(e) =>
                        setCodexApproval(e.target.value as CodexApproval | "")
                      }
                      className="min-h-11 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-base text-zinc-100 md:min-h-0 md:text-sm"
                    >
                      <option value="">(默认)</option>
                      {CODEX_APPROVAL_POLICIES.map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={codexBypass}
                      onChange={(e) => setCodexBypass(e.target.checked)}
                      className="mt-1"
                    />
                    <span className="flex-1">
                      <span className="text-amber-400">
                        跳过审批 + 沙箱 (<code>--dangerously-bypass-approvals-and-sandbox</code>)
                      </span>
                      <span className="block text-xs text-zinc-500">
                        危险：仅限受外部沙箱保护的环境。
                      </span>
                    </span>
                  </label>
                </>
              )}
            </div>
          )}
        </div>
      </form>

      {/* 移动端全屏目录选择面板 */}
      {isMobile && open && (
        <div
          id="cwd-listbox"
          role="listbox"
          className="fixed inset-0 z-50 flex flex-col bg-zinc-950"
        >
          <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-900 px-3 py-2">
            <input
              ref={mobileSearchRef}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setCwd(e.target.value);
              }}
              placeholder={loadingDirs ? "扫描中..." : "搜索目录或输入路径"}
              className="min-h-11 flex-1 rounded border border-zinc-700 bg-zinc-900 px-3 py-2 text-base text-zinc-100"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
            />
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="min-h-11 min-w-11 rounded px-3 text-base text-zinc-300 active:bg-zinc-800"
            >
              取消
            </button>
          </div>
          <div className="flex-1 overflow-auto">{renderDirList("mobile")}</div>
          {!loadingDirs && dirs.length > 0 && (
            <div className="flex items-center justify-between border-t border-zinc-800 bg-zinc-900 px-4 py-2 text-sm text-zinc-500">
              <span>
                显示 {filtered.length} / {dirs.length}
              </span>
              <button
                type="button"
                onClick={refresh}
                className="min-h-11 px-2 text-emerald-400"
              >
                重新扫描
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
