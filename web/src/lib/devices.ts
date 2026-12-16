/**
 * 设备管理 API：列出已绑定设备 + 踢人。
 *
 * Worker：
 *   GET  /devices              -> {devices: DeviceInfo[]}
 *   POST /devices/:id/kick     -> {ok, deviceId, kicked}
 *
 * 鉴权：bearer JWT（单人工具，任何持 token 的设备都能管所有设备）。
 */
import { useCallback, useEffect, useState } from "react";
import { useWsConfig } from "./ws";
import { resolveWorkerUrl } from "./token";

export interface DeviceInfo {
  deviceId: string;
  label: string;
  createdAt: number; // ms
  lastSeen: number; // ms
  connected: boolean;
  isCurrent: boolean;
}

/**
 * 30s in-memory cache，止血 Workers KV list 配额（1000/day free tier）。
 * 单 entry（不按 token 区分）：单人工具，浏览器只跑一个 token。
 * 手动刷新通过 clearDevicesCache() 击穿。
 */
const DEVICES_CACHE_TTL_MS = 30_000;
let _devicesCache: { at: number; list: DeviceInfo[]; token: string } | null = null;

export function clearDevicesCache(): void {
  _devicesCache = null;
}

export async function fetchDevices(
  workerUrl: string,
  token: string,
  force = false,
): Promise<DeviceInfo[]> {
  if (
    !force &&
    _devicesCache &&
    _devicesCache.token === token &&
    Date.now() - _devicesCache.at < DEVICES_CACHE_TTL_MS
  ) {
    return _devicesCache.list;
  }
  const resp = await fetch(workerUrl.replace(/\/$/, "") + "/devices", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) throw new Error(`list failed: ${resp.status}`);
  const json = (await resp.json()) as { devices: DeviceInfo[] };
  _devicesCache = { at: Date.now(), list: json.devices, token };
  return json.devices;
}

export async function kickDevice(
  workerUrl: string,
  token: string,
  deviceId: string,
): Promise<number> {
  const resp = await fetch(
    workerUrl.replace(/\/$/, "") + "/devices/" + encodeURIComponent(deviceId) + "/kick",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  if (!resp.ok) throw new Error(`kick failed: ${resp.status}`);
  const json = (await resp.json()) as { kicked: number };
  return json.kicked;
}

/**
 * 每 5s 轮询一次设备列表；返回 list / loading / error / reload。
 * token / workerUrl 缺失时不发请求。
 */
export function useDevices(): {
  devices: DeviceInfo[];
  loading: boolean;
  error: string | null;
  reload: () => void;
} {
  const token = useWsConfig((s) => s.token);
  const wsUrl = useWsConfig((s) => s.url);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const reload = useCallback(() => {
    clearDevicesCache();
    setTick((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!token) {
      setLoading(false);
      setDevices([]);
      return;
    }
    let cancelled = false;
    const workerUrl = resolveWorkerUrl(wsUrl);
    fetchDevices(workerUrl, token)
      .then((list) => {
        if (cancelled) return;
        setDevices(list);
        setError(null);
        setLoading(false);
      })
      .catch((e) => {
        if (cancelled) return;
        setError((e as Error).message);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, wsUrl, tick]);

  // 5s 轮询取消（消耗 KV list 配额）。改成纯手动刷新 + 30s cache。
  // 用户停留管理界面也不会持续打 KV list。

  return { devices, loading, error, reload };
}
