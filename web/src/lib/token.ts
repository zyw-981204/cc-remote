/**
 * JWT 工具 + 续期逻辑。
 *
 * Worker 把 `/token/refresh` 暴露出来，浏览器侧：
 *   - 解 JWT exp（仅 base64url decode payload，不做签名校验，签名校验由 Worker 兜底）
 *   - 调 /token/refresh 换新 token（保留 deviceId）
 *   - 用 hook `useTokenExpiry` 暴露「还剩多少秒」给 UI
 *
 * 设计：
 *   - 不 revoke 旧 jti（多设备友好）
 *   - 续期失败不自动跳 /approve，由 UI 决定
 *   - localStorage key 不变（`cc-remote.token` / `cc-remote.jti`）
 */
import { useEffect, useState } from "react";
import { useWsConfig } from "./ws";

export interface RefreshResult {
  token: string;
  deviceId: string;
  jti: string;
  exp: number;
}

/**
 * base64url decode JWT payload，提取 `exp` (epoch seconds)。
 * 失败 / 没 exp 字段 / 不是合法 JWT → 返回 null。
 */
export function parseJwtExp(token: string): number | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payloadB64 = parts[1]!;
    // base64url → base64
    const norm = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
    const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
    const json = atob(norm + pad);
    const payload = JSON.parse(json) as { exp?: number };
    if (typeof payload.exp !== "number") return null;
    return payload.exp;
  } catch {
    return null;
  }
}

/**
 * 从 ws(s) URL 还原 http(s) origin（跟 ws.ts 里的同款逻辑）。
 *   wss://host/path -> https://host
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

/**
 * 优先用 localStorage 里 Approve 页存的 worker URL；
 * 退到根据当前 ws URL 推。本机 ws://localhost:7777 没有 refresh endpoint，
 * 调用方应自己判断 token 为空 / 是本地直连模式时不调。
 */
export function resolveWorkerUrl(wsUrl: string): string {
  const stored = localStorage.getItem("cc-remote.worker.url");
  if (stored) return stored.replace(/\/$/, "");
  return httpOriginFromWsUrl(wsUrl).replace(/\/$/, "");
}

/**
 * 调 POST /token/refresh，拿新 token。fetch 失败重试一次（spec 约束）。
 * 返回 null 表示续期失败，调用方决定要不要给 UI 反馈。
 */
export async function refreshToken(
  workerUrl: string,
  currentToken: string,
): Promise<RefreshResult | null> {
  const url = workerUrl.replace(/\/$/, "") + "/token/refresh";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${currentToken}` },
      });
      if (!resp.ok) {
        // 4xx 一般是 token 过期 / revoked / 签名错，重试也救不回来
        if (resp.status >= 400 && resp.status < 500) return null;
        // 5xx fallthrough 重试
        continue;
      }
      const json = (await resp.json()) as RefreshResult;
      if (!json.token || !json.jti) return null;
      return json;
    } catch {
      // network error → 重试
    }
  }
  return null;
}

/**
 * Hook：返回当前 token 的过期信息。每 30s 重算一次。
 *   - 没 token / 没法解析 exp → secondsLeft = null
 *   - 已过期 → secondsLeft < 0
 */
export function useTokenExpiry(): {
  expiresAt: Date | null;
  secondsLeft: number | null;
} {
  const token = useWsConfig((s) => s.token);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const id = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000);
    return () => window.clearInterval(id);
  }, []);

  if (!token) return { expiresAt: null, secondsLeft: null };
  const exp = parseJwtExp(token);
  if (exp === null) return { expiresAt: null, secondsLeft: null };
  return {
    expiresAt: new Date(exp * 1000),
    secondsLeft: exp - now,
  };
}

/**
 * 续期成功后同步 token 到 store + localStorage（jti 单独存）。
 */
export function applyRefreshedToken(result: RefreshResult) {
  useWsConfig.getState().setToken(result.token);
  localStorage.setItem("cc-remote.jti", result.jti);
}
