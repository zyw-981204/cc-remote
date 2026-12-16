import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams, Navigate } from "react-router-dom";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { Frame } from "@cc-remote/shared";
import { wsClient, useConnectionStatus } from "../lib/ws";
import { useDaemonsStore } from "../lib/daemons";
import { LiveChatPanel } from "../components/LiveChatPanel";
import { useSessionChatStore } from "../lib/session-chat";

// 注：b64 编码 + input 帧合并已下沉到 wsClient.sendInput(sessionId, raw)。
// 这里所有"发输入字符给 daemon"的地方都走 wsClient.sendInput，不再手动构帧。

export function SessionPage() {
  const { sessionId, daemonName } = useParams<{ sessionId: string; daemonName: string }>();
  const nav = useNavigate();
  const connStatus = useConnectionStatus();
  const currentDaemon = useDaemonsStore((s) => s.currentDaemon);
  const setCurrentDaemon = useDaemonsStore((s) => s.setCurrentDaemon);

  // Sync URL daemonName into store on mount
  useEffect(() => {
    if (daemonName && daemonName !== currentDaemon) {
      setCurrentDaemon(daemonName);
    }
  }, [daemonName, currentDaemon, setCurrentDaemon]);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const hiddenInputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const keyboardUpRef = useRef(false);
  const vvResizeTimerRef = useRef<number | null>(null);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const ctrlArmedRef = useRef(false);
  ctrlArmedRef.current = ctrlArmed;
  // 完整对话面板（脱离 xterm 看 jsonl 里的全量消息流，可自由滚动）
  const [chatOpen, setChatOpen] = useState(false);
  // 触摸 tap vs swipe 判定（终端区域点 = 弹键盘，滑动 = 滚 xterm scrollback）
  const touchStartRef = useRef<{ y: number; x: number; moved: boolean } | null>(null);
  // 隐藏 textarea 累积输入的「最后发送过的内容」；每次 onInput 只算 diff 发增量
  // 这样 iOS 语音识别 / IME 拼音逐步更新 textarea 时不会被打断。
  const lastSentValueRef = useRef("");
  // IME 拼音组合中（compositionstart..end），跳过 onInput 不发部分中间态
  const composingRef = useRef(false);
  // session-chat store trigger 相关 refs
  const lastInputAtRef = useRef(0);
  const inputDebounceRef = useRef<number | null>(null);
  const dataDebounceRef = useRef<number | null>(null);

  /** 把 textarea 当前内容跟上次已发对比，只发新增部分；支持删除→backspace。 */
  function processInputDelta(textarea: HTMLTextAreaElement) {
    const value = textarea.value;
    const prev = lastSentValueRef.current;
    if (value === prev) return;
    // 找公共前缀
    let i = 0;
    while (i < value.length && i < prev.length && value[i] === prev[i]) i++;
    // 删除部分：prev[i..] → 发对应数量 \x7f
    if (i < prev.length) {
      sendInput("\x7f".repeat(prev.length - i));
    }
    // 新增部分：value[i..] → 发出去
    if (i < value.length) {
      const newChars = value.slice(i);
      if (ctrlArmedRef.current && newChars[0]) {
        sendChar(newChars[0]);
        if (newChars.length > 1) sendInput(newChars.slice(1));
      } else {
        sendInput(newChars);
      }
    }
    lastSentValueRef.current = value;
    // 不要 reset textarea：iOS 语音识别 (dictation) 维护内部 transcript 状态，
    // 我们清空后它会把整段 transcript 重新塞回来 → diff 看到「新内容」整段重发
    // → claude 收到重复输入。textarea 是 1×1 屏外，再大都没 UI 影响，让它涨。
  }

  /** Send a raw ASCII / UTF-8 string to the session. 走合并通道（rAF flush）。 */
  function sendInput(s: string) {
    if (!sessionId) return;
    lastInputAtRef.current = Date.now();
    wsClient.sendInput(sessionId, s);
    // Trigger 3: input 后 2s 刷新 chat（debounced）
    if (inputDebounceRef.current) window.clearTimeout(inputDebounceRef.current);
    inputDebounceRef.current = window.setTimeout(() => {
      useSessionChatStore.getState().refresh(sessionId);
    }, 2000);
  }

  /** Send a single character, honoring an armed Ctrl modifier. */
  function sendChar(ch: string) {
    if (!sessionId || !ch) return;
    if (ctrlArmedRef.current && ch.length === 1) {
      const code = ch.toLowerCase().charCodeAt(0);
      // Ctrl-A..Z -> 0x01..0x1A; Ctrl-[ -> 0x1b etc.
      let ctrlByte: number | null = null;
      if (code >= 97 && code <= 122) ctrlByte = code - 96;
      else if (code >= 64 && code <= 95) ctrlByte = code - 64;
      if (ctrlByte !== null) {
        sendInput(String.fromCharCode(ctrlByte));
        setCtrlArmed(false);
        return;
      }
      setCtrlArmed(false);
    }
    sendInput(ch);
  }

  useEffect(() => {
    if (!sessionId || !containerRef.current) return;

    const term = new Terminal({
      convertEol: false,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      // 移动端原来 15px，claude idle TUI 只用 7-8 行，剩下大片 xterm 空 row 显眼；
      // 缩到 13 让行数变多 ~30%，claude 内容占比从 ~25% 提高到 ~40%，视觉上空白没那么扎眼。
      // 桌面继续 13（一直就够清晰）。
      fontSize: 13,
      theme: {
        background: "#0a0a0a",
        foreground: "#e5e5e5",
      },
      cursorBlink: true,
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;

    function syncSize() {
      if (!fitRef.current || !termRef.current || !sessionId) return;
      fitRef.current.fit();
      wsClient.send({
        t: "resize",
        sessionId,
        cols: termRef.current.cols,
        rows: termRef.current.rows,
      });
    }

    // 桌面物理键盘 -> daemon。移动端这条路径不会触发（xterm 的 textarea 在屏外但 iOS 不弹软键盘）
    const dispose1 = term.onData((data) => {
      if (!sessionId) return;
      // 如果 Ctrl 已 armed 且收到单字符，走 sendChar 让 ctrl combine 生效
      if (ctrlArmedRef.current && data.length === 1) {
        sendChar(data);
        return;
      }
      wsClient.sendInput(sessionId, data);
    });

    const handler = (f: Frame) => {
      if (f.t === "data" && f.sessionId === sessionId) {
        const bin = atob(f.b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        term.write(bytes);
        // Trigger 4: 活跃输入窗口内有 data 帧 → 3s 后刷新 chat（debounced）
        if (Date.now() - lastInputAtRef.current < 60_000) {
          if (dataDebounceRef.current) window.clearTimeout(dataDebounceRef.current);
          dataDebounceRef.current = window.setTimeout(() => {
            if (sessionId) useSessionChatStore.getState().refresh(sessionId);
          }, 3000);
        }
      }
      if (f.t === "exit" && f.sessionId === sessionId) {
        const msg = (() => {
          switch (f.reason?.kind) {
            case "cli-exit":         return `[CLI 退出，code=${f.reason.code}]`;
            case "tmux-killed":      return f.reason.intentional ? "[会话已结束]" : "[会话被外部 tmux kill]";
            case "tmux-server-dead": return `[tmux server 已死 — 请回到列表点 resume 重启]`;
            case "unknown":          return `[会话退出（原因未知）]`;
            default:                 return `[会话退出, code=${f.code}]`; // 旧 daemon 兼容
          }
        })();
        term.write(`\r\n\x1b[33m${msg}\x1b[0m\r\n`);
      }
    };
    const off = wsClient.on(handler);

    // 注意：attach 由下面那个 useEffect 守住 connection status 后再发；
    // 这里只 syncSize 即可（resize 即便 WS 没连 daemon 也不需要）
    syncSize();
    window.addEventListener("resize", syncSize);

    // iOS 软键盘弹起不 reflow viewport，靠 visualViewport.resize 感知后重 fit + 滚到底
    // 防抖 + 仅在键盘状态真正切换时才改 outer.style.height，避免 URL bar 展开/收起
    // 反复触发导致的视觉抖动。
    //
    // 注：用户实测此方案虽然 fit 防抖期间有轻微视觉错位（"卡卡"），但 idle claude
    // 内容贴底显示比 ResizeObserver + dvh 方案体验更好（不会留大片空白），故保留。
    const vv = window.visualViewport;
    const onVVResize = () => {
      if (!vv) return;
      const keyboardUp = window.innerHeight - vv.height > 100;
      const stateChanged = keyboardUp !== keyboardUpRef.current;

      if (stateChanged) {
        const outer = containerRef.current?.parentElement?.parentElement;
        if (outer) {
          outer.style.height = keyboardUp ? `${vv.height}px` : "";
        }
        keyboardUpRef.current = keyboardUp;
      }

      if (vvResizeTimerRef.current !== null) {
        window.clearTimeout(vvResizeTimerRef.current);
      }
      vvResizeTimerRef.current = window.setTimeout(() => {
        if (!fitRef.current || !termRef.current) return;
        fitRef.current.fit();
        wsClient.send({
          t: "resize",
          sessionId,
          cols: termRef.current.cols,
          rows: termRef.current.rows,
        });
        termRef.current.scrollToBottom();
        vvResizeTimerRef.current = null;
      }, 150);
    };
    vv?.addEventListener("resize", onVVResize);

    return () => {
      window.removeEventListener("resize", syncSize);
      vv?.removeEventListener("resize", onVVResize);
      if (vvResizeTimerRef.current !== null) {
        window.clearTimeout(vvResizeTimerRef.current);
      }
      off();
      dispose1.dispose();
      wsClient.send({ t: "detach", sessionId });
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [sessionId]);

  // 连上 WS 才发 attach + 把当前 cols/rows 同步给 daemon。
  // 这里覆盖两个场景：
  //   1. 页面刷新（fresh page load）：mount 时 WS 还在 connecting → 之前直接发会被
  //      silent drop → 终端永远空白。等 connected 再发就拿得到 replay。
  //   2. 网络抖 / WS 重连：status 经历 connected → disconnected → connected 重连
  //      时再发一次 attach，让 daemon push 最新 ring buffer snapshot。
  useEffect(() => {
    if (connStatus !== "connected" || !sessionId) return;
    wsClient.send({ t: "attach", sessionId });
    if (termRef.current) {
      wsClient.send({
        t: "resize",
        sessionId,
        cols: termRef.current.cols,
        rows: termRef.current.rows,
      });
    }
  }, [connStatus, sessionId]);

  // PWA / 后台切前台：visibilitychange → 重 attach 拉一次最新 buffer
  // 移动端把页面切到后台超过 30s，iOS / Android 会冻结 WS，回前台 status 会重连，
  // 上面的 useEffect 已经会 attach；但若 WS 仍 OPEN 状态没断（短时切换），visibility
  // 事件是唯一信号。两个都监听，重复 attach 是 idempotent 操作。
  useEffect(() => {
    function onVisible() {
      if (document.visibilityState === "visible" && sessionId) {
        wsClient.send({ t: "attach", sessionId });
      }
    }
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [sessionId]);

  // --- session-chat store triggers ---

  // Trigger 1: 首次连接 / 重连后强制拉 chat（绕过 visibility + debounce）
  useEffect(() => {
    if (connStatus !== "connected" || !sessionId) return;
    useSessionChatStore.getState().refresh(sessionId, { force: true });
  }, [connStatus, sessionId]);

  // Trigger 2: visibility resume → 刷新 chat
  useEffect(() => {
    if (!sessionId) return;
    const onVis = () => {
      if (!document.hidden) {
        useSessionChatStore.getState().refresh(sessionId);
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [sessionId]);

  if (!sessionId) {
    return <div className="p-4 text-sm text-zinc-500">missing session id</div>;
  }

  // Ensure daemonName is in URL; if coming from old /s/:id route, daemonName will be undefined.
  // The redirect is handled in main.tsx routing (legacy route redirects).


  const toolbarBtn =
    "min-h-10 min-w-10 shrink-0 rounded border border-zinc-700 px-3 text-sm text-zinc-300 active:bg-zinc-800 focus:bg-zinc-800 focus:outline-none";

  /** 阻止按钮 mousedown 偷走 textarea focus（避免软键盘收起抖动）。 */
  const preventFocusSteal = (e: React.MouseEvent) => e.preventDefault();

  async function sendImageBlob(blob: Blob, mime: string, filename?: string) {
    if (!sessionId) return;
    const MAX = 10 * 1024 * 1024;
    if (blob.size > MAX) {
      alert(`图片过大（${(blob.size / 1024 / 1024).toFixed(1)} MB），上限 10 MB`);
      return;
    }
    const buf = await blob.arrayBuffer();
    const u8 = new Uint8Array(buf);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) {
      bin += String.fromCharCode(...u8.subarray(i, i + chunk));
    }
    const b64Encoded = btoa(bin);
    wsClient.send({
      t: "paste-image",
      sessionId,
      b64: b64Encoded,
      mime,
      filename,
    });
  }

  async function handlePaste() {
    try {
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imageType = item.types.find((t) => t.startsWith("image/"));
          if (imageType) {
            const blob = await item.getType(imageType);
            await sendImageBlob(blob, imageType);
            return;
          }
        }
      }
    } catch (e) {
      console.warn("[paste] clipboard.read failed, falling back to text:", e);
    }
    try {
      const text = await navigator.clipboard.readText();
      if (text) sendInput(text);
    } catch (e) {
      console.warn("[paste] readText failed", e);
      alert("无法读取剪贴板，请检查浏览器权限");
    }
  }

  return (
    <div className="flex h-full flex-col bg-[#0a0a0a]">
      {/* 顶部 sessionId / kill 行（保留原结构） */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 pt-[calc(env(safe-area-inset-top)+0.5rem)] text-xs text-zinc-500">
        <span className="min-w-0 flex-1 truncate">{sessionId}</span>
        <button
          onClick={() => hiddenInputRef.current?.focus()}
          onMouseDown={preventFocusSteal}
          aria-label="keyboard"
          className="min-h-11 shrink-0 rounded border border-zinc-700 px-3 py-2 text-sm text-zinc-300 active:bg-zinc-800 hover:bg-zinc-800"
          title="弹起软键盘"
        >
          ⌨
        </button>
        <button
          onClick={handlePaste}
          onMouseDown={preventFocusSteal}
          aria-label="paste"
          className="min-h-11 shrink-0 rounded border border-zinc-700 px-3 py-2 text-sm text-zinc-300 active:bg-zinc-800 hover:bg-zinc-800"
          title="粘贴剪贴板"
        >
          📋
        </button>
        <button
          onClick={() => fileInputRef.current?.click()}
          onMouseDown={preventFocusSteal}
          aria-label="upload image"
          className="min-h-11 shrink-0 rounded border border-zinc-700 px-3 py-2 text-sm text-zinc-300 active:bg-zinc-800 hover:bg-zinc-800"
          title="上传图片（相册 / 拍照）"
        >
          📷
        </button>
        <button
          onClick={() => setChatOpen(true)}
          onMouseDown={preventFocusSteal}
          className="min-h-11 shrink-0 rounded border border-zinc-700 px-3 py-2 text-sm text-zinc-300 active:bg-zinc-800 hover:bg-zinc-800"
          title="脱离 xterm 看完整 jsonl 对话流（可自由滚动）"
        >
          📜
        </button>
        <button
          onClick={() => {
            if (confirm("结束这个会话？")) {
              wsClient.send({ t: "kill", sessionId });
              nav("/");
            }
          }}
          onMouseDown={preventFocusSteal}
          className="min-h-11 shrink-0 rounded border border-red-900 px-3 py-2 text-sm text-red-400 active:bg-red-950 hover:bg-red-950"
        >
          kill
        </button>
      </div>

      {/* 触屏工具栏：sticky on top of terminal。
          隐藏条件用 `(pointer: fine)` 而不是 `md:` 宽度断点 —— 之前 iPad 横屏 1024px
          命中 md+ 就把工具栏藏了，用户没了 Esc/Ctrl/方向键。pointer:fine 只匹配主指针是
          鼠标/触控板的设备（Mac），iPad 即便外接 Magic Keyboard，主指针仍是 touch (coarse)，
          工具栏会保留。 */}
      <div className="sticky top-0 z-10 flex gap-1 overflow-x-auto bg-[#0a0a0a]/95 px-2 py-2 backdrop-blur [@media(pointer:fine)]:hidden">
        <button className={toolbarBtn} onMouseDown={preventFocusSteal} onClick={() => sendInput("\x1b")}>
          Esc
        </button>
        <button className={toolbarBtn} onMouseDown={preventFocusSteal} onClick={() => sendInput("\t")}>
          Tab
        </button>
        {/* 显式 Enter 按钮：iOS / Android 软键盘的「换行/发送」键在某些 IME 下
            不会触发 onKeyDown Enter（特别是 dictation / 拼音确认），导致用户没法
            提交。这个按钮永远发 \r 给终端，bulletproof。 */}
        <button
          className={toolbarBtn}
          onMouseDown={preventFocusSteal}
          onClick={() => sendInput("\r")}
          aria-label="enter"
        >
          ↵
        </button>
        <button
          className={`${toolbarBtn} ${ctrlArmed ? "border-amber-500 bg-amber-900/40 text-amber-200" : ""}`}
          onMouseDown={preventFocusSteal}
          onClick={() => setCtrlArmed((v) => !v)}
          aria-pressed={ctrlArmed}
        >
          Ctrl{ctrlArmed ? "•" : ""}
        </button>
        {/* Ctrl-C 直达：发 0x03 中断当前命令 / 取消 claude/codex 流式输出。
            红色边框跟普通按钮区分，避免误触；跟右上 kill（杀整个 session）也有视觉差。 */}
        <button
          className={`${toolbarBtn} border-red-800 text-red-300 active:bg-red-950 hover:bg-red-950`}
          onMouseDown={preventFocusSteal}
          onClick={() => sendInput("\x03")}
          aria-label="send Ctrl-C"
          title="Ctrl-C（中断当前命令）"
        >
          ^C
        </button>
        <button className={toolbarBtn} onMouseDown={preventFocusSteal} onClick={() => sendInput("\x1b[A")} aria-label="up">
          ↑
        </button>
        <button className={toolbarBtn} onMouseDown={preventFocusSteal} onClick={() => sendInput("\x1b[B")} aria-label="down">
          ↓
        </button>
        <button className={toolbarBtn} onMouseDown={preventFocusSteal} onClick={() => sendInput("\x1b[D")} aria-label="left">
          ←
        </button>
        <button className={toolbarBtn} onMouseDown={preventFocusSteal} onClick={() => sendInput("\x1b[C")} aria-label="right">
          →
        </button>
        {/* 滚动浏览历史输出：调 xterm 自己的 viewport scroll，不发任何字节给 daemon */}
        <button
          className={toolbarBtn}
          onMouseDown={preventFocusSteal}
          onClick={() => {
            const t = termRef.current;
            if (t) t.scrollLines(-Math.max(1, t.rows - 2));
          }}
          aria-label="page up"
        >
          ⇞
        </button>
        <button
          className={toolbarBtn}
          onMouseDown={preventFocusSteal}
          onClick={() => {
            const t = termRef.current;
            if (t) t.scrollLines(Math.max(1, t.rows - 2));
          }}
          aria-label="page down"
        >
          ⇟
        </button>
        <button
          className={toolbarBtn}
          onMouseDown={preventFocusSteal}
          onClick={() => termRef.current?.scrollToTop()}
          aria-label="scroll to top"
        >
          ⤒
        </button>
        <button
          className={toolbarBtn}
          onMouseDown={preventFocusSteal}
          onClick={() => termRef.current?.scrollToBottom()}
          aria-label="scroll to bottom"
        >
          ⤓
        </button>
      </div>

      {/*
        终端区。
        历史问题：原来 onClick 一律 focus textarea → 想滚动 scrollback 时，
        手指 release 触发 onClick → 弹软键盘干扰阅读。
        修：用 touch 事件 + 移动距离阈值区分「点」 vs 「滑」：
          - 没移动 (<10px) = tap → 聚焦 textarea 弹键盘
          - 移动了 = 滑动 → 不做事，让 xterm 自己处理 scroll
        桌面继续 onClick focus（无 touch 干扰，正常 click 没 mousemove）。
      */}
      <div
        className="relative flex-1 overflow-hidden px-2 pb-[calc(env(safe-area-inset-bottom)+0.5rem)]"
        onTouchStart={(e) => {
          const t = e.touches[0];
          if (!t) return;
          touchStartRef.current = { y: t.clientY, x: t.clientX, moved: false };
        }}
        onTouchMove={(e) => {
          const ts = touchStartRef.current;
          const t = e.touches[0];
          if (!ts || !t) return;
          const dy = Math.abs(t.clientY - ts.y);
          const dx = Math.abs(t.clientX - ts.x);
          if (dy > 10 || dx > 10) ts.moved = true;
        }}
        onTouchEnd={() => {
          const ts = touchStartRef.current;
          touchStartRef.current = null;
          if (ts && !ts.moved) {
            if (document.activeElement !== hiddenInputRef.current) {
              hiddenInputRef.current?.focus();
            }
          }
        }}
        onClick={() => {
          // 桌面 click 路径（touch 不会走这里因为 touchend 不冒泡成 click 时 React
          // 仍会触发 onClick；用 matchMedia 双保险只在桌面 focus）
          if (!window.matchMedia("(max-width: 768px)").matches) {
            hiddenInputRef.current?.focus();
          }
        }}
      >
        <div ref={containerRef} className="h-full w-full" />
        {/*
          移动端软键盘输入入口：
          - iOS WebKit 拒绝对完全屏外/0×0/opacity-0 元素的 programmatic focus（不弹键盘）。
          - 必须 on-screen + 非零尺寸 + 不可视。用 1×1 透明放在右下角。
          - tabIndex 用 0 让它能被 focus；aria-hidden 不加（iOS 会跳过）。
        */}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            await sendImageBlob(file, file.type || "image/png", file.name);
            e.target.value = "";
          }}
        />
        <textarea
          ref={hiddenInputRef}
          tabIndex={0}
          className="absolute bottom-0 right-0 h-[1px] w-[1px] resize-none border-0 bg-transparent p-0 text-base text-transparent caret-transparent opacity-0 outline-none"
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          onInput={(e) => {
            // IME 拼音组合中（compositionstart..end）跳过；compositionend 后会再触发一次 onInput
            if (composingRef.current) return;
            processInputDelta(e.currentTarget);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            // 立即结算一次，把组合完成的字符发出去
            processInputDelta(e.currentTarget);
          }}
          onKeyDown={(e) => {
            // Enter / Backspace / 方向键不走 textarea，直接拦截发原始字节
            // preventDefault 让 textarea 内容不变，lastSentValueRef 也不更新
            if (e.key === "Enter") {
              e.preventDefault();
              sendInput("\r");
            } else if (e.key === "Backspace") {
              // 如果 textarea 里有内容（语音识别累积的），删它最后一个字符 + 同步 ref；
              // 否则发 backspace 给终端
              const ta = e.currentTarget;
              if (ta.value.length > 0) {
                e.preventDefault();
                ta.value = ta.value.slice(0, -1);
                processInputDelta(ta);
              } else {
                e.preventDefault();
                sendInput("\x7f");
              }
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              sendInput("\x1b[A");
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              sendInput("\x1b[B");
            } else if (e.key === "ArrowLeft") {
              e.preventDefault();
              sendInput("\x1b[D");
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              sendInput("\x1b[C");
            }
          }}
        />
      </div>

      {chatOpen && (
        <LiveChatPanel
          sessionId={sessionId}
          onClose={() => setChatOpen(false)}
        />
      )}
    </div>
  );
}
