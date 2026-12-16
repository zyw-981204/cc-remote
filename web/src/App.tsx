import { useEffect, useRef, useState } from "react";
import { Outlet, Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import {
  retryConnection,
  useConnectionStatus,
  useWsConfig,
  type ConnectionErrorReason,
} from "./lib/ws";
import {
  applyRefreshedToken,
  refreshToken,
  resolveWorkerUrl,
  useTokenExpiry,
} from "./lib/token";
import { useDaemons } from "./lib/daemons";

/**
 * 把 worker / WS 返回的 fatal reason 映射成「文案 + 推荐恢复动作」。
 *
 * 恢复动作类型：
 *  - "refresh"：调 /token/refresh 续期；适用于 token 自身的问题（过期 / jti 被撤销）
 *  - "rebind"：清 localStorage 跳 /approve 重新绑定；适用于设备级 / 篡改 / 物理踢下线
 */
function describeConnectionError(reason: ConnectionErrorReason): {
  title: string;
  hint: string;
  action: "refresh" | "rebind" | "retry";
  actionLabel: string;
} {
  switch (reason) {
    case "expired":
      return {
        title: "Token 已过期",
        hint: "上次绑定的 token 自然过期了（默认 7 天 TTL）。点续期签发新 token。",
        action: "refresh",
        actionLabel: "续期",
      };
    case "jti-revoked":
      return {
        title: "Token 已撤销",
        hint: "你在某处主动 revoke 了这条 token（设备没被踢）。续期会用同一个 deviceId 出新 token。",
        action: "refresh",
        actionLabel: "续期",
      };
    case "device-revoked":
    case "kicked":
      // 两种状态实际是同一个 kick 操作的两个感知路径：
      //  - kicked: 当前 WS 还连着，收到 4001 强关
      //  - device-revoked: 重连时 /ws-ticket 返回 401
      // 文案统一以免用户以为是两个不同问题
      return {
        title: "设备已被踢下线",
        hint: "可能是另一台设备在「设备管理」里点了「踢掉」。token 已失效，需要重新绑定。",
        action: "rebind",
        actionLabel: "重新绑定",
      };
    case "invalid-signature":
      return {
        title: "Token 签名无效",
        hint: "本地 token 跟 Worker 当前 JWT_SECRET 对不上（可能 secret 轮换过，或 token 被篡改）。重新绑定。",
        action: "rebind",
        actionLabel: "重新绑定",
      };
    case "malformed":
      return {
        title: "Token 格式损坏",
        hint: "本地 localStorage 里的 token 已经不是有效 JWT。重新绑定。",
        action: "rebind",
        actionLabel: "重新绑定",
      };
    case "wrong-scope":
      return {
        title: "Token scope 异常",
        hint: "这个 token 没有 browser scope，可能是别的服务签的。重新绑定。",
        action: "rebind",
        actionLabel: "重新绑定",
      };
    case "missing-token":
      return {
        title: "没有 token",
        hint: "localStorage 里没存 token。需要先绑定设备。",
        action: "rebind",
        actionLabel: "去绑定",
      };
    case "connection-stuck":
      return {
        title: "连不上服务器",
        hint: "连续 5 次重连都失败（不是鉴权错）。可能是 worker 挂了、网络断了、或者本地代理出问题。点「重试」从头试一遍。",
        action: "retry",
        actionLabel: "重试",
      };
  }
}

// 自动续期阈值：token 剩余 < 24h 时打开页面自动续期一次
const AUTO_REFRESH_THRESHOLD_SECONDS = 24 * 60 * 60;

export function App() {
  const loc = useLocation();
  const nav = useNavigate();
  const conn = useConnectionStatus();
  const isDetail = loc.pathname.startsWith("/s/");
  const { secondsLeft } = useTokenExpiry();
  const token = useWsConfig((s) => s.token);
  const wsUrl = useWsConfig((s) => s.url);
  const connectionError = useWsConfig((s) => s.connectionError);
  const transientNotice = useWsConfig((s) => s.transientNotice);

  // Initialize daemon list on mount (also kicks off WS subscription + pending flush)
  useDaemons();

  const [refreshing, setRefreshing] = useState(false);
  const [flashOk, setFlashOk] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const autoTriedRef = useRef(false);

  async function doRebind() {
    // 清本地凭据 + 跳 approve
    localStorage.removeItem("cc-remote.jti");
    useWsConfig.getState().setToken(null);
    useWsConfig.getState().setConnectionError(null);
    nav("/approve");
  }

  async function doRefresh(): Promise<boolean> {
    if (!token) return false;
    setRefreshing(true);
    setErrMsg(null);
    try {
      const workerUrl = resolveWorkerUrl(wsUrl);
      const result = await refreshToken(workerUrl, token);
      if (!result) {
        setErrMsg("续期失败，请重新绑定");
        return false;
      }
      applyRefreshedToken(result);
      setFlashOk(true);
      window.setTimeout(() => setFlashOk(false), 1500);
      return true;
    } finally {
      setRefreshing(false);
    }
  }

  // 自动续期：剩 < 24h 时打开页面调一次（兜底，只调一次）
  useEffect(() => {
    if (autoTriedRef.current) return;
    if (!token) return;
    if (secondsLeft === null) return;
    if (secondsLeft <= 0) return; // 已过期不自动续（Worker 会拒）
    if (secondsLeft >= AUTO_REFRESH_THRESHOLD_SECONDS) return;
    autoTriedRef.current = true;
    // silent：失败不打扰用户，用户主动续期再给反馈
    void refreshToken(resolveWorkerUrl(wsUrl), token).then((r) => {
      if (r) applyRefreshedToken(r);
    });
  }, [token, secondsLeft, wsUrl]);

  // 错误 toast 3 秒自动消
  useEffect(() => {
    if (!errMsg) return;
    const t = window.setTimeout(() => setErrMsg(null), 3000);
    return () => window.clearTimeout(t);
  }, [errMsg]);

  // transientNotice 5 秒兜底自清（onopen 成功重连时会立即清；这里防止重连一直失败时 toast 永久挂着）
  useEffect(() => {
    if (!transientNotice) return;
    const t = window.setTimeout(() => useWsConfig.getState().setTransientNotice(null), 5000);
    return () => window.clearTimeout(t);
  }, [transientNotice]);

  return (
    <div className="flex h-full flex-col">
      <header className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-y-1 border-b border-zinc-800 bg-zinc-950/90 px-4 py-2 pt-[calc(env(safe-area-inset-top)+0.5rem)] backdrop-blur">
        <div className="flex items-center gap-2 md:gap-3">
          {isDetail ? (
            <Link
              to="/"
              className="inline-flex min-h-11 items-center px-2 py-2 text-sm text-zinc-400 hover:text-zinc-100 md:min-h-0 md:py-1 md:text-sm"
            >
              ← 返回
            </Link>
          ) : (
            <h1 className="hidden text-base font-medium tracking-wide text-zinc-300 sm:block md:text-sm">
              cc-remote
            </h1>
          )}
          {/* Top nav — hidden on mobile, replaced by bottom tab bar */}
          <nav className="ml-0 hidden items-center gap-1 md:ml-2 md:flex">
            <TopLink to="/" end>
              Sessions
            </TopLink>
            <TopLink to="/history">历史</TopLink>
            <TopLink to="/opc">Company</TopLink>
            <TopLink to="/devices">设备</TopLink>
            <TopLink to="/audit">审计</TopLink>
          </nav>
        </div>
        <div className="flex min-h-11 items-center gap-2 px-1 py-1 text-xs md:min-h-0">
          <DaemonSwitcher />
          {token && secondsLeft !== null && (
            <>
              <ExpiryBadge secondsLeft={secondsLeft} flash={flashOk} />
              <button
                type="button"
                onClick={() => void doRefresh()}
                disabled={refreshing}
                className="inline-flex min-h-8 items-center rounded border border-zinc-700 px-2 text-xs text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-50"
                title="续期当前 token（保留 deviceId，签发新 jti / 新 exp）"
              >
                {refreshing ? "续期中…" : "续期"}
              </button>
            </>
          )}
          <span
            className={
              "inline-block h-2.5 w-2.5 rounded-full " +
              (conn === "connected"
                ? "bg-emerald-500"
                : conn === "connecting"
                  ? "animate-pulse bg-amber-500"
                  : "bg-red-500")
            }
          />
          <span className="text-zinc-500">
            {conn === "connected"
              ? "online"
              : conn === "connecting"
                ? "connecting"
                : "offline"}
          </span>
          {conn !== "connected" && token && (
            <button
              type="button"
              onClick={() => retryConnection()}
              className="inline-flex min-h-8 items-center rounded border border-zinc-700 px-2 text-xs text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
              title="取消当前连接尝试并重新连接"
            >
              重连
            </button>
          )}
        </div>
      </header>
      {errMsg && (
        <div className="sticky top-[calc(env(safe-area-inset-top)+3rem)] z-10 mx-auto mt-2 max-w-md rounded border border-red-900 bg-red-950/90 px-3 py-2 text-sm text-red-200 shadow-lg">
          {errMsg}
        </div>
      )}
      {transientNotice && (
        <div className="sticky top-[calc(env(safe-area-inset-top)+3rem)] z-10 mx-auto mt-2 max-w-md rounded border border-amber-900 bg-amber-950/90 px-3 py-2 text-sm text-amber-200 shadow-lg">
          {transientNotice}
        </div>
      )}
      {connectionError && (
        <ConnectionErrorBanner
          reason={connectionError}
          onRefresh={async () => {
            const ok = await doRefresh();
            if (!ok) {
              // 续期失败 = token 已经无救（device-revoked 也用 refresh 拒）；提示重绑
              setErrMsg("续期失败，需要重新绑定");
            }
          }}
          onRebind={doRebind}
          refreshing={refreshing}
        />
      )}
      <main className="flex-1 overflow-auto pb-[calc(theme(spacing.16)+env(safe-area-inset-bottom))] md:pb-0">
        <Outlet />
      </main>
      {/* Bottom tab bar — mobile only */}
      <nav
        className="fixed inset-x-0 bottom-0 z-20 flex border-t border-zinc-800 bg-zinc-950/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden"
        aria-label="Primary"
      >
        <BottomLink to="/" end>
          Sessions
        </BottomLink>
        <BottomLink to="/history">历史</BottomLink>
        <BottomLink to="/opc">Company</BottomLink>
        <BottomLink to="/devices">设备</BottomLink>
        <BottomLink to="/audit">审计</BottomLink>
      </nav>
    </div>
  );
}

/**
 * 顶 nav daemon 切换 dropdown。
 * - 展示当前 daemon name + 状态点（绿在线 / 灰离线）。
 * - 点开列所有 daemon，online 优先排序，选中切换 currentDaemon。
 * - 全部离线 / 无 daemon 时显示灰态。
 */
function DaemonSwitcher() {
  const { daemons, current, setCurrent } = useDaemons();
  const [open, setOpen] = useState(false);

  if (daemons.length === 0) {
    return (
      <span className="hidden items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-500 md:inline-flex">
        <span className="inline-block h-2 w-2 rounded-full bg-zinc-600" />
        无 daemon
      </span>
    );
  }

  const currentInfo = daemons.find((d) => d.name === current);

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex min-h-8 items-center gap-1.5 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
        title="切换 daemon"
      >
        <DaemonDot online={currentInfo?.online ?? false} />
        <span className="max-w-[80px] truncate">{current ?? "—"}</span>
        <span className="text-zinc-600">▾</span>
      </button>
      {open && (
        <>
          {/* Backdrop to close dropdown */}
          <div
            className="fixed inset-0 z-30"
            onClick={() => setOpen(false)}
          />
          <div className="absolute right-0 top-full z-40 mt-1 min-w-[140px] overflow-hidden rounded border border-zinc-700 bg-zinc-900 shadow-xl">
            {daemons.map((d) => (
              <button
                key={d.name}
                type="button"
                onClick={() => {
                  setCurrent(d.name);
                  setOpen(false);
                }}
                className={
                  "flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-zinc-800 " +
                  (d.name === current ? "bg-zinc-800 text-zinc-100" : "text-zinc-300")
                }
              >
                <DaemonDot online={d.online} />
                <span className="truncate">{d.name}</span>
                {!d.online && (
                  <span className="ml-auto shrink-0 text-[10px] text-zinc-500">(offline)</span>
                )}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function DaemonDot({ online }: { online: boolean }) {
  return (
    <span
      className={
        "inline-block h-2 w-2 shrink-0 rounded-full " +
        (online ? "bg-emerald-500" : "bg-zinc-600")
      }
    />
  );
}

function ConnectionErrorBanner({
  reason,
  onRefresh,
  onRebind,
  refreshing,
}: {
  reason: ConnectionErrorReason;
  onRefresh: () => void;
  onRebind: () => void;
  refreshing: boolean;
}) {
  const { title, hint, action, actionLabel } = describeConnectionError(reason);
  return (
    <div className="sticky top-[calc(env(safe-area-inset-top)+3rem)] z-10 mx-auto mt-2 w-[calc(100%-1rem)] max-w-2xl rounded border border-red-900 bg-red-950/95 px-3 py-2.5 text-red-100 shadow-lg">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{title}</div>
          <div className="mt-0.5 text-xs text-red-300/80">{hint}</div>
        </div>
        <div className="flex shrink-0 gap-2">
          {action === "refresh" && (
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              className="inline-flex min-h-9 items-center rounded bg-red-700 px-3 text-xs font-medium text-red-50 hover:bg-red-600 disabled:opacity-50"
            >
              {refreshing ? "续期中…" : actionLabel}
            </button>
          )}
          {action === "rebind" && (
            <button
              type="button"
              onClick={onRebind}
              className="inline-flex min-h-9 items-center rounded bg-red-700 px-3 text-xs font-medium text-red-50 hover:bg-red-600"
            >
              {actionLabel}
            </button>
          )}
          {action === "retry" && (
            <button
              type="button"
              onClick={() => retryConnection()}
              className="inline-flex min-h-9 items-center rounded bg-red-700 px-3 text-xs font-medium text-red-50 hover:bg-red-600"
            >
              {actionLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function ExpiryBadge({ secondsLeft, flash }: { secondsLeft: number; flash: boolean }) {
  const { text, tone } = formatExpiry(secondsLeft);
  const base = "rounded px-1.5 py-0.5 text-[11px] font-medium tabular-nums transition-colors ";
  const toneCls =
    tone === "danger"
      ? "bg-red-950 text-red-300 border border-red-900"
      : tone === "warn"
        ? "bg-amber-950 text-amber-300 border border-amber-900"
        : "bg-zinc-900 text-zinc-400 border border-zinc-800";
  const flashCls = flash ? "ring-1 ring-emerald-500/60" : "";
  return <span className={base + toneCls + " " + flashCls}>{text}</span>;
}

function formatExpiry(secondsLeft: number): { text: string; tone: "ok" | "warn" | "danger" } {
  if (secondsLeft < 0) return { text: "已过期", tone: "danger" };
  if (secondsLeft < 3600) {
    const mins = Math.max(1, Math.floor(secondsLeft / 60));
    return { text: `${mins} 分后过期`, tone: "danger" };
  }
  if (secondsLeft < 86400) {
    const hours = Math.floor(secondsLeft / 3600);
    return { text: `${hours} 小时后过期`, tone: "warn" };
  }
  const days = Math.floor(secondsLeft / 86400);
  return { text: `${days} 天后过期`, tone: "ok" };
}

function TopLink({
  to,
  end,
  children,
}: {
  to: string;
  end?: boolean;
  children: React.ReactNode;
}) {
  return (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        "inline-flex min-h-11 items-center rounded px-3 py-2 text-sm md:min-h-0 md:py-1 md:text-xs " +
        (isActive
          ? "bg-zinc-800 text-zinc-100"
          : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200")
      }
    >
      {children}
    </NavLink>
  );
}

function BottomLink({
  to,
  end,
  children,
}: {
  to: string;
  end?: boolean;
  children: React.ReactNode;
}) {
  return (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        "flex min-h-14 flex-1 items-center justify-center px-3 py-2 text-sm " +
        (isActive
          ? "text-zinc-100"
          : "text-zinc-500 hover:text-zinc-300 active:text-zinc-200")
      }
    >
      {children}
    </NavLink>
  );
}
