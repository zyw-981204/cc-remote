/**
 * 设备绑定页：用户首次访问浏览器时跑这步。
 *
 * 流程：
 *   1. 用户在 Mac 终端从 wrangler 拿到一次性绑定码（APPROVE_PSK）
 *   2. 用户在此页输入 绑定码 + label
 *   3. POST <worker>/devices/approve {code, label} -> {token, deviceId, jti}
 *   4. 存 localStorage（token + jti）跳回 /
 */
import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useWsConfig } from "../lib/ws";

// ?code= 自动绑定的等待秒数（给用户反悔机会）
const AUTO_SUBMIT_SECONDS = 3;

// 优先用 build 时注入的 VITE_WORKER_URL；否则回退到当前 origin（仅 prod）
const DEFAULT_WORKER_URL =
  (import.meta.env.VITE_WORKER_URL as string | undefined) ??
  (typeof window !== "undefined" && window.location.hostname !== "localhost"
    ? `https://${window.location.host}`
    : "https://cc-remote.<your-subdomain>.workers.dev");

export function ApprovePage() {
  const nav = useNavigate();
  const setToken = useWsConfig((s) => s.setToken);
  const wsUrl = useWsConfig((s) => s.url);
  const setUrl = useWsConfig((s) => s.setUrl);
  const [searchParams] = useSearchParams();

  const [workerUrl, setWorkerUrl] = useState<string>(
    localStorage.getItem("cc-remote.worker.url") ?? DEFAULT_WORKER_URL,
  );
  const [code, setCode] = useState(searchParams.get("code") ?? "");
  const [label, setLabel] = useState(searchParams.get("label") ?? getDefaultLabel());

  // 自动绑定：如果 ?code= 已带，3 秒倒计时后自动提交（用户可见，可取消）
  const [autoCountdown, setAutoCountdown] = useState<number | null>(
    searchParams.get("code") ? AUTO_SUBMIT_SECONDS : null,
  );
  useEffect(() => {
    if (autoCountdown === null) return;
    if (autoCountdown <= 0) {
      // 倒计时归零 → 触发提交
      const form = document.getElementById("approve-form");
      if (form) (form as HTMLFormElement).requestSubmit();
      return;
    }
    const t = setTimeout(() => setAutoCountdown((c) => (c === null ? null : c - 1)), 1000);
    return () => clearTimeout(t);
  }, [autoCountdown]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const resp = await fetch(`${workerUrl.replace(/\/$/, "")}/devices/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code.trim(), label: label.trim() || "browser" }),
      });
      if (!resp.ok) {
        const txt = await resp.text();
        throw new Error(`worker rejected: ${resp.status} ${txt}`);
      }
      const json = (await resp.json()) as { token: string; deviceId: string; jti?: string };
      setToken(json.token);
      localStorage.setItem("cc-remote.worker.url", workerUrl);
      // 存 jti 方便后续 /devices/me/revoke
      if (json.jti) localStorage.setItem("cc-remote.jti", json.jti);
      // 同步 ws.url 到云端
      const wssUrl = workerUrl.replace(/^https?:/, "wss:").replace(/\/$/, "") + "/ws/browser";
      setUrl(wssUrl);
      nav("/");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-md px-4 py-6">
      <h2 className="mb-3 text-lg font-medium">绑定新设备</h2>
      <p className="mb-1 text-sm text-zinc-400">
        在 Mac 终端跑 <code className="rounded bg-zinc-800 px-1.5 py-0.5">cc-remote approve</code> 取到一个一次性短码（5min 有效），输入到下面。
      </p>
      <p className="mb-4 text-xs text-zinc-500">
        提示：每次 <code className="rounded bg-zinc-800 px-1 py-0.5">cc-remote approve</code> 都生成新短码，多设备绑定不需要重置 PSK。
      </p>
      {autoCountdown !== null && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded border border-emerald-900 bg-emerald-950/40 px-3 py-2 text-sm text-emerald-200">
          <span>{autoCountdown} 秒后自动绑定</span>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                setAutoCountdown(null);
                const form = document.getElementById("approve-form");
                if (form) (form as HTMLFormElement).requestSubmit();
              }}
              className="inline-flex min-h-11 items-center rounded bg-emerald-600 px-3 text-sm font-medium text-zinc-100 hover:bg-emerald-500 md:min-h-0 md:py-1 md:text-xs"
            >
              立即绑定
            </button>
            <button
              type="button"
              onClick={() => setAutoCountdown(null)}
              className="inline-flex min-h-11 items-center rounded border border-zinc-700 px-3 text-sm text-zinc-200 hover:bg-zinc-800 md:min-h-0 md:py-1 md:text-xs"
            >
              取消
            </button>
          </div>
        </div>
      )}
      <form id="approve-form" onSubmit={(e) => { setAutoCountdown(null); onSubmit(e); }} className="space-y-3">
        <label className="block text-sm">
          <span className="text-zinc-400">Worker URL</span>
          <input
            value={workerUrl}
            onChange={(e) => setWorkerUrl(e.target.value)}
            placeholder="https://cc-remote.<sub>.workers.dev"
            className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-3 py-2 text-base text-zinc-100 md:py-1 md:text-sm"
            required
          />
        </label>
        <label className="block text-sm">
          <span className="text-zinc-400">绑定码</span>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="paste your approve code"
            className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-3 py-2 font-mono text-base tracking-widest text-zinc-100 md:py-1 md:text-sm"
            required
          />
        </label>
        <label className="block text-sm">
          <span className="text-zinc-400">设备名</span>
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-3 py-2 text-base text-zinc-100 md:py-1 md:text-sm"
          />
        </label>
        {err && <div className="rounded border border-red-900 bg-red-950 px-3 py-2 text-sm text-red-200">{err}</div>}
        <button
          type="submit"
          disabled={busy}
          className="inline-flex w-full min-h-11 items-center justify-center rounded bg-emerald-600 px-3 py-2 text-sm font-medium text-zinc-100 hover:bg-emerald-500 disabled:opacity-50 md:w-auto"
        >
          {busy ? "绑定中…" : "绑定"}
        </button>
      </form>
      <div className="mt-6 text-xs text-zinc-500">
        当前 WS: <code className="text-zinc-400">{wsUrl}</code>
      </div>
    </div>
  );
}

// 默认 label 带「MM-DD HH:mm」后缀，避免多次绑定同设备出现同名条目（用户反馈"名字一样不好区分"）。
function getDefaultLabel(): string {
  const ua = navigator.userAgent;
  let base = "browser";
  if (/iPhone/.test(ua)) base = "iPhone";
  else if (/iPad/.test(ua)) base = "iPad";
  else if (/Mac/.test(ua)) base = "Mac";
  else if (/Android/.test(ua)) base = "Android";
  else if (/Windows/.test(ua)) base = "Windows PC";
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const suffix = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${base} ${suffix}`;
}
