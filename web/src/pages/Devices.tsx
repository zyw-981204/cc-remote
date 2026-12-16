/**
 * 设备管理页：列出所有绑定设备 + 在线状态 + 「踢掉」按钮。
 *
 * UX：
 *   - 在线设备置顶，离线按 lastSeen 降序
 *   - 当前自己这台带「当前设备」徽章 + 踢掉时弹二次确认
 *   - 5s 自动轮询（hook 里实现）
 */
import { useState } from "react";
import { useDevices, kickDevice } from "../lib/devices";
import { useWsConfig } from "../lib/ws";
import { resolveWorkerUrl } from "../lib/token";

export function DevicesPage() {
  const { devices, loading, error, reload } = useDevices();
  const token = useWsConfig((s) => s.token);
  const wsUrl = useWsConfig((s) => s.url);
  const [busy, setBusy] = useState<string | null>(null);
  const [opErr, setOpErr] = useState<string | null>(null);

  async function onKick(deviceId: string, label: string, isCurrent: boolean) {
    if (!token) return;
    const confirmMsg = isCurrent
      ? `要踢掉「${label}」吗？这就是当前这台设备，踢掉后你会被登出，需要重新绑定。`
      : `要踢掉「${label}」吗？该设备的 token 立即失效，活跃 WS 会被断开。`;
    if (!window.confirm(confirmMsg)) return;
    setBusy(deviceId);
    setOpErr(null);
    try {
      await kickDevice(resolveWorkerUrl(wsUrl), token, deviceId);
      reload();
      if (isCurrent) {
        // 自己被踢：清本地凭据 + 跳 approve
        localStorage.removeItem("cc-remote.jti");
        useWsConfig.getState().setToken("");
        window.location.href = "/approve";
      }
    } catch (e) {
      setOpErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mx-auto max-w-3xl px-4 py-4">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-base font-medium text-zinc-200">已绑定设备</h2>
        <button
          type="button"
          onClick={reload}
          className="inline-flex min-h-9 items-center rounded border border-zinc-700 px-3 text-xs text-zinc-300 hover:bg-zinc-800"
        >
          ↻ 刷新
        </button>
      </div>
      <p className="mb-3 text-xs text-zinc-500">
        在线 = 当前有 WebSocket 连着。离线但未过期的设备依然能持 token 重连。
        「踢掉」会立刻吊销该设备的 token，无论它在不在线。
      </p>
      {opErr && (
        <div className="mb-3 rounded border border-red-900 bg-red-950 px-3 py-2 text-sm text-red-200">
          {opErr}
        </div>
      )}
      {error && (
        <div className="mb-3 rounded border border-red-900 bg-red-950 px-3 py-2 text-sm text-red-200">
          加载失败：{error}
        </div>
      )}
      <ul className="divide-y divide-zinc-800 overflow-hidden rounded-lg border border-zinc-800">
        {loading && devices.length === 0 && (
          <li className="px-4 py-3 text-base text-zinc-500 md:text-sm">加载中…</li>
        )}
        {!loading && devices.length === 0 && (
          <li className="px-4 py-3 text-base text-zinc-500 md:text-sm">
            没有已注册设备。（早期绑定的设备没注册表条目，下次绑定才会出现。）
          </li>
        )}
        {devices.map((d) => (
          <li
            key={d.deviceId}
            className="flex flex-col gap-2 px-4 py-3 md:flex-row md:items-center md:justify-between"
          >
            <div className="flex min-w-0 items-center gap-3">
              <span
                className={
                  "inline-block h-2.5 w-2.5 shrink-0 rounded-full " +
                  (d.connected ? "bg-emerald-500" : "bg-zinc-600")
                }
                aria-label={d.connected ? "online" : "offline"}
              />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate text-base text-zinc-100 md:text-sm">
                    {d.label}
                  </span>
                  {d.isCurrent && (
                    <span className="shrink-0 rounded border border-emerald-800 bg-emerald-950/50 px-1.5 py-0.5 text-[10px] font-medium uppercase text-emerald-300">
                      当前设备
                    </span>
                  )}
                  {d.connected && !d.isCurrent && (
                    <span className="shrink-0 rounded border border-sky-800 bg-sky-950/50 px-1.5 py-0.5 text-[10px] font-medium uppercase text-sky-300">
                      在线
                    </span>
                  )}
                </div>
                <div className="mt-0.5 font-mono text-[11px] text-zinc-500">
                  {d.deviceId.slice(0, 8)} · 绑定 {formatAt(d.createdAt)} · 最近 {formatAt(d.lastSeen)}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onKick(d.deviceId, d.label, d.isCurrent)}
              disabled={busy === d.deviceId}
              className={
                "shrink-0 self-start rounded border px-3 py-1.5 text-xs md:self-auto " +
                (d.isCurrent
                  ? "border-amber-900 text-amber-300 hover:bg-amber-950/40"
                  : "border-red-900 text-red-300 hover:bg-red-950/40") +
                " disabled:opacity-50"
              }
            >
              {busy === d.deviceId ? "踢中…" : "踢掉"}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function formatAt(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (sameDay) return hhmm;
  const sameYear = d.getFullYear() === now.getFullYear();
  if (sameYear) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
