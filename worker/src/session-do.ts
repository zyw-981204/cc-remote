/**
 * GlobalDO（单 DO 架构）：所有浏览器和 daemon 都连这一个 DO 实例。
 *
 * 多 daemon 联邦（Phase 2, spec 2026-05-24）：
 *   - daemons: Map<name, DaemonConn>   —— 多 daemon 同时在线，按 name 路由
 *   - browser → daemon: 帧必须带 targetDaemon，缺失返 error 帧
 *   - daemon → browser: DO 在 fanout 前注入 daemonName（双保险）
 *   - ring buffer key: "<daemonName>/<sessionId>"
 *   - sessionListByDaemon: 每台 daemon 最新 session-list-result 缓存
 *   - offline grace: daemon 断开后 5min 保留 sessionList 缓存（UI 灰态）
 *
 * WS close codes:
 *   4001 = kicked (browser)
 *   4002 = daemon name invalid
 *   4003 = daemon replaced (same name, new connection)
 *   4010 = daemon idle timeout (no heartbeat > 90s)
 *   4011 = browser idle timeout (no message > 5min)
 */
import { decodeFrame, encodeFrame, type Frame } from "@cc-remote/shared";
import type { Env } from "./env";
import { addAuditDO, listAuditDO, type AuditEvent } from "./audit-store";

const RING_BUFFER_BYTES_PER_SESSION = 200 * 1024;

/**
 * JSON-level helper: parse raw frame string, inject daemonName, re-encode via
 * encodeFrame so the output is always a valid discriminated-union Frame.
 * Used only as fallback for unknown/future frame types in handleBridgeMessage.
 */
function injectDaemonName(raw: string, name: string): string {
  const obj = JSON.parse(raw) as Record<string, unknown>;
  const patched = { ...obj, daemonName: name };
  // encodeFrame requires a valid Frame; cast through unknown for forward compat.
  return encodeFrame(patched as unknown as Frame);
}

/** daemon name 合法性校验（同 DaemonNameSchema，避免 shared import 在 DO context 里不可用时 inline）。 */
const DAEMON_NAME_RE = /^[a-z0-9-]{1,32}$/;

/** 5 分钟 grace period（ms）：daemon 断开后保留 sessionList 缓存。 */
const DAEMON_OFFLINE_GRACE_MS = 5 * 60 * 1000;

/** Idle scan 周期：alarm 触发频率（ms）。 */
const IDLE_SCAN_INTERVAL_MS = 60 * 1000;
/** daemon 心跳静默上限（ms）：超时主动 close 4010，daemon 端 cloud-ws 自动重连。
 *  daemon 25s ping × 3 + 15s margin。 */
const DAEMON_IDLE_TIMEOUT_MS = 90 * 1000;
/** browser 静默上限（ms）：超时主动 close 4011，前端自动重连（toast 提示）。
 *  iOS Safari 后台 JS 节流（setInterval 被冻），25s heartbeat 发不出去；
 *  5min 实测会在用户切微信/锁屏几分钟回来时就触发；放到 30min 仍然能拦
 *  真正僵尸 tab（一开就忘的浏览器），又不会折腾正常 iOS 切后台用户。 */
const BROWSER_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/** DeviceRecord：与 index.ts 中同名 type 保持字段一致。 */
interface DeviceRecord {
  deviceId: string;
  label: string;
  createdAt: number;
  lastSeen: number;
}

/** Phase 7: 通用 expiring value 包装（DO storage 没原生 TTL，用 expAt 字段模拟）。 */
interface ExpiringValue<T> {
  v: T;
  expAt: number; // ms epoch
}

/** Phase 7: ratelimit / lockout 用的 in-memory key 前缀。 */
const DEVICE_PREFIX = "device:";
const REV_JTI_PREFIX = "rev-jti:";
const REV_DEVICE_PREFIX = "rev-device:";
const TICKET_PREFIX = "ticket:";
const PENDING_CODE_PREFIX = "pending-code:";
const PSK_USED_PREFIX = "psk-used:";

/** Phase 7: device record TTL（30d，与 worker 原有逻辑一致）。 */
const DEVICE_TTL_SEC = 60 * 60 * 24 * 30;

interface PerSession {
  seq: number;
  buffer: { seq: number; raw: string; size: number }[];
  bufferBytes: number;
}

interface BrowserConn {
  ws: WebSocket;
  attachedSessions: Set<string>; // "<daemonName>/<sessionId>" keys
  deviceId: string;
  label: string;
  connectedAt: number;
  /** 最近一次收到任意 frame 的 ts；超过 BROWSER_IDLE_TIMEOUT_MS 会被 alarm 主动 close 4011。 */
  lastSeen: number;
}

/** 活跃 daemon 连接记录。 */
interface DaemonConn {
  ws: WebSocket;
  name: string;
  connectedAt: number;
  lastHeartbeat: number;
  /** cf-connecting-ip header value captured at connect time, for audit forensics. */
  remoteAddr: string;
}

export class SessionDO implements DurableObject {
  state: DurableObjectState;
  private env: Env;

  /** name → 活跃 daemon 连接 */
  private daemons = new Map<string, DaemonConn>();
  /** name → 最新 session-list-result 的 raw frames（仅保留最新一条，daemon 下次 list 覆盖） */
  private sessionListByDaemon = new Map<string, string[]>();
  /** offline grace：name → 离线时间戳；5min 内保留 sessionList 缓存让 UI 灰态 */
  private daemonOfflineSince = new Map<string, number>();
  /** grace 定时器 handle（防止多次 close 重复触发） */
  private daemonOfflineTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private browsers = new Map<WebSocket, BrowserConn>();
  /** "<daemonName>/<sessionId>" → PerSession ring buffer */
  private sessions = new Map<string, PerSession>();

  // ── Phase 7: devices = single source of truth (DO storage + in-memory cache) ──
  /**
   * device:<id> 全量缓存。Phase 7 起 cache 是唯一源（DO storage 是持久化层）。
   * 进程启动时从 DO storage 一次性 hydrate 进来；后续 put/delete 同步更新 cache + storage。
   */
  private devicesCache = new Map<string, DeviceRecord>();
  /** cache 是否已从 DO storage hydrate 过（构造时立即触发）。 */
  private devicesCacheHydrated = false;

  // ── Phase 7: ratelimit / lockout in-memory (DO 重启重置，可接受) ───────────────
  /** key = `<kind>:<ip>` → 窗口内计数 + 起始时间 */
  private rateLimits = new Map<string, { count: number; windowStart: number }>();
  /** key = ip → 锁定到期时间（ms epoch） */
  private lockouts = new Map<string, number>();
  /** ratelimit gc 定时器（每 60s 清窗口过期的 entry） */
  private rateLimitsGcTimer: ReturnType<typeof setInterval> | null = null;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;

    // Phase 7: 启动时立刻 hydrate devices cache 从 DO storage（blockConcurrencyWhile
    // 让首批请求等 hydrate 完成，避免 cache 短暂空白时 listDevices 漏数据）。
    this.state.blockConcurrencyWhile(async () => {
      await this.hydrateDevicesFromStorage();
    });

    // Phase 7: 每分钟 GC 一次过期的 ratelimit 窗口（防 Map 无限增长）
    this.rateLimitsGcTimer = setInterval(() => this.gcRateLimits(), 60_000);
  }

  /** 写一条 audit（DO storage 路径）。所有 DO 内部调用点统一走这个方法。 */
  private async audit(event: AuditEvent): Promise<void> {
    await addAuditDO(this.state, event);
  }

  // ── Phase 7: 通用 expiring value helper（DO storage 无原生 TTL，用 expAt 模拟）──

  /** 写入 expiring 值。`ttlSec` < 0 表示无过期（不应使用）。 */
  private async putExpiring<T>(
    prefix: string,
    key: string,
    value: T,
    ttlSec: number,
  ): Promise<void> {
    const wrapper: ExpiringValue<T> = { v: value, expAt: Date.now() + ttlSec * 1000 };
    await this.state.storage.put(prefix + key, wrapper);
  }

  /** 读取 expiring 值；已过期则 delete + return null（lazy expire）。 */
  private async getExpiring<T>(prefix: string, key: string): Promise<T | null> {
    const fullKey = prefix + key;
    const wrapper = await this.state.storage.get<ExpiringValue<T>>(fullKey);
    if (!wrapper) return null;
    if (Date.now() > wrapper.expAt) {
      await this.state.storage.delete(fullKey);
      return null;
    }
    return wrapper.v;
  }

  /** 一次性消费：读 + 立刻删（成功消费返回 value，已过期或不存在返回 null）。 */
  private async consumeExpiring<T>(prefix: string, key: string): Promise<T | null> {
    const fullKey = prefix + key;
    const wrapper = await this.state.storage.get<ExpiringValue<T>>(fullKey);
    if (!wrapper) return null;
    await this.state.storage.delete(fullKey);
    if (Date.now() > wrapper.expAt) return null;
    return wrapper.v;
  }

  // ── Phase 7: device 单一源 (in-memory cache + DO storage 持久化) ───────────────

  /** 启动时把 device:* 从 DO storage 全量装载进 cache。一个 DO 进程只跑一次。 */
  private async hydrateDevicesFromStorage(): Promise<void> {
    if (this.devicesCacheHydrated) return;
    // DO storage list 不消耗 KV 配额（本地 SQLite scan）。
    const map = await this.state.storage.list<DeviceRecord>({ prefix: DEVICE_PREFIX });
    const fresh = new Map<string, DeviceRecord>();
    for (const [, rec] of map.entries()) {
      if (rec && rec.deviceId) fresh.set(rec.deviceId, rec);
    }
    this.devicesCache = fresh;
    this.devicesCacheHydrated = true;
  }

  /** 写一条 device 记录：DO storage + cache 同步更新。 */
  private async putDevice(rec: DeviceRecord): Promise<void> {
    await this.state.storage.put(DEVICE_PREFIX + rec.deviceId, rec);
    this.devicesCache.set(rec.deviceId, rec);
  }

  /** 读一条 device 记录：cache 优先 miss 时读 DO storage 兜底（异常路径，cache 永远应是真源）。 */
  private async getDevice(id: string): Promise<DeviceRecord | null> {
    const cached = this.devicesCache.get(id);
    if (cached) return cached;
    const rec = await this.state.storage.get<DeviceRecord>(DEVICE_PREFIX + id);
    if (rec) {
      this.devicesCache.set(id, rec);
      return rec;
    }
    return null;
  }

  /** 删一条 device 记录：DO storage + cache 同步删。 */
  private async deleteDevice(id: string): Promise<void> {
    await this.state.storage.delete(DEVICE_PREFIX + id);
    this.devicesCache.delete(id);
  }

  // ── Phase 7: ratelimit / lockout (in-memory) ────────────────────────────────

  /**
   * 增加 ratelimit 计数。
   *
   * @returns `{count, blocked}` —— `blocked=true` 表示当前已超 max（caller 应拒绝请求）。
   *           计数 increment 在 check 之后做，即「拒绝后不再 +1」（避免攻击者刷高 count
   *           延长窗口）。
   */
  private checkAndIncrRateLimit(
    kind: string,
    ip: string,
    max: number,
    windowSec: number,
  ): { count: number; blocked: boolean } {
    const key = kind + ":" + ip;
    const now = Date.now();
    let entry = this.rateLimits.get(key);
    if (!entry || now - entry.windowStart > windowSec * 1000) {
      entry = { count: 0, windowStart: now };
      this.rateLimits.set(key, entry);
    }
    if (entry.count >= max) {
      return { count: entry.count, blocked: true };
    }
    entry.count += 1;
    return { count: entry.count, blocked: false };
  }

  /** 清空指定 ratelimit 计数（成功路径上调用，避免影响下个用户）。 */
  private resetRateLimit(kind: string, ip: string): void {
    this.rateLimits.delete(kind + ":" + ip);
  }

  /** 查询是否被 lockout。过期 entry lazy 删除。 */
  private isLockedOut(ip: string): boolean {
    const expAt = this.lockouts.get(ip);
    if (!expAt) return false;
    if (Date.now() > expAt) {
      this.lockouts.delete(ip);
      return false;
    }
    return true;
  }

  /** 设置 lockout（TTL 单位秒）。 */
  private setLockout(ip: string, ttlSec: number): void {
    this.lockouts.set(ip, Date.now() + ttlSec * 1000);
  }

  /** GC 过期 ratelimit / lockout entry（防 Map 无限增长）。每 60s 跑一次。 */
  private gcRateLimits(): void {
    const now = Date.now();
    // ratelimit 窗口最长 60s（approve / issue 都是 60s 窗口），过 2 倍清掉
    for (const [k, entry] of this.rateLimits.entries()) {
      if (now - entry.windowStart > 120_000) {
        this.rateLimits.delete(k);
      }
    }
    for (const [ip, expAt] of this.lockouts.entries()) {
      if (now > expAt) {
        this.lockouts.delete(ip);
      }
    }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    // ── 内部 HTTP 路由 ──────────────────────────────────────────────────────────

    if (url.pathname === "/__internal/active") {
      const list = Array.from(this.browsers.values()).map((c) => ({
        deviceId: c.deviceId,
        label: c.label,
        connectedAt: c.connectedAt,
      }));
      return Response.json({ active: list });
    }

    if (url.pathname === "/__internal/kick") {
      const target = url.searchParams.get("deviceId") ?? "";
      let kicked = 0;
      for (const conn of this.browsers.values()) {
        if (conn.deviceId === target) {
          try {
            conn.ws.close(4001, "kicked");
          } catch {
            // ignore
          }
          kicked++;
        }
      }
      return Response.json({ kicked });
    }

    if (url.pathname === "/__internal/daemons") {
      // 返回所有当前在线 + grace 内离线的 daemon 信息
      const result: {
        name: string;
        online: boolean;
        connectedAt: number | null;
        lastHeartbeat: number | null;
        hasCachedSessions: boolean;
      }[] = [];

      // 在线 daemon
      for (const [name, conn] of this.daemons.entries()) {
        result.push({
          name,
          online: true,
          connectedAt: conn.connectedAt,
          lastHeartbeat: conn.lastHeartbeat,
          hasCachedSessions: this.sessionListByDaemon.has(name),
        });
      }

      // grace 内离线 daemon（不在 daemons map 中但 offlineSince 还在）
      for (const [name, offlineSince] of this.daemonOfflineSince.entries()) {
        if (!this.daemons.has(name)) {
          const elapsed = Date.now() - offlineSince;
          if (elapsed < DAEMON_OFFLINE_GRACE_MS) {
            result.push({
              name,
              online: false,
              connectedAt: null,
              lastHeartbeat: null,
              hasCachedSessions: this.sessionListByDaemon.has(name),
            });
          }
        }
      }

      return Response.json({ daemons: result });
    }

    // ── Phase 6: audit DO storage ───────────────────────────────────────────────

    if (url.pathname === "/__internal/audit-list") {
      const rawLimit = parseInt(url.searchParams.get("limit") ?? "100", 10);
      const limit = Math.min(isNaN(rawLimit) ? 100 : rawLimit, 200);
      const cursor = url.searchParams.get("cursor") ?? "";
      const result = await listAuditDO(this.state, {
        limit,
        cursor: cursor || undefined,
      });
      return Response.json(result);
    }

    if (url.pathname === "/__internal/audit-add" && req.method === "POST") {
      // worker-side audit writes (approve / token-refresh / kick) forward here
      // 以便所有 audit 数据都集中在 DO storage，避免分裂 in KV + DO storage 两处。
      let event: AuditEvent;
      try {
        event = (await req.json()) as AuditEvent;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!event || typeof event.action !== "string") {
        return new Response("invalid event", { status: 400 });
      }
      await this.audit(event);
      return Response.json({ ok: true });
    }

    // ── Phase 7: devices = DO storage single source ─────────────────────────────

    if (url.pathname === "/__internal/devices") {
      const currentDeviceId = url.searchParams.get("currentDeviceId") ?? "";
      // active set from in-DO browsers map (real-time)
      const activeSet = new Set<string>();
      for (const conn of this.browsers.values()) {
        activeSet.add(conn.deviceId);
      }
      const devices = Array.from(this.devicesCache.values())
        .map((d) => ({
          deviceId: d.deviceId,
          label: d.label,
          createdAt: d.createdAt,
          lastSeen: d.lastSeen,
          connected: activeSet.has(d.deviceId),
          isCurrent: currentDeviceId !== "" && d.deviceId === currentDeviceId,
        }))
        .sort((a, b) => {
          if (a.connected !== b.connected) return a.connected ? -1 : 1;
          return b.lastSeen - a.lastSeen;
        });
      return Response.json({ devices });
    }

    if (url.pathname === "/__internal/device-get") {
      const id = url.searchParams.get("id") ?? "";
      if (!id) return new Response("missing id", { status: 400 });
      const rec = await this.getDevice(id);
      return Response.json({ device: rec });
    }

    if (url.pathname === "/__internal/device-put" && req.method === "POST") {
      let rec: DeviceRecord;
      try {
        rec = (await req.json()) as DeviceRecord;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!rec || typeof rec.deviceId !== "string" || typeof rec.label !== "string") {
        return new Response("invalid record", { status: 400 });
      }
      await this.putDevice(rec);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/__internal/device-delete" && req.method === "POST") {
      let body: { id?: string };
      try {
        body = (await req.json()) as { id?: string };
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      const id = body.id ?? "";
      if (!id) return new Response("missing id", { status: 400 });
      await this.deleteDevice(id);
      return Response.json({ ok: true });
    }

    // ── Phase 7: ticket (一次性 WS ticket，5min TTL) ───────────────────────────

    if (url.pathname === "/__internal/ticket-put" && req.method === "POST") {
      let body: { ticket?: string; deviceId?: string; ttlSec?: number };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!body.ticket || !body.deviceId) {
        return new Response("missing ticket/deviceId", { status: 400 });
      }
      const ttl = body.ttlSec ?? 300;
      await this.putExpiring(TICKET_PREFIX, body.ticket, body.deviceId, ttl);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/__internal/ticket-consume" && req.method === "POST") {
      let body: { ticket?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!body.ticket) return new Response("missing ticket", { status: 400 });
      const deviceId = await this.consumeExpiring<string>(TICKET_PREFIX, body.ticket);
      return Response.json({ deviceId });
    }

    // ── Phase 7: pending-code (一次性短码，5min TTL) ───────────────────────────

    if (url.pathname === "/__internal/pending-code-put" && req.method === "POST") {
      let body: { code?: string; ttlSec?: number };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!body.code) return new Response("missing code", { status: 400 });
      const ttl = body.ttlSec ?? 300;
      await this.putExpiring(PENDING_CODE_PREFIX, body.code, 1, ttl);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/__internal/pending-code-consume" && req.method === "POST") {
      let body: { code?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!body.code) return new Response("missing code", { status: 400 });
      const v = await this.consumeExpiring<number>(PENDING_CODE_PREFIX, body.code);
      return Response.json({ hit: v !== null });
    }

    // ── Phase 7: psk:used (PSK 一次性标记，7d TTL) ─────────────────────────────

    if (url.pathname === "/__internal/psk-used-check" && req.method === "POST") {
      let body: { fp?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!body.fp) return new Response("missing fp", { status: 400 });
      const v = await this.getExpiring<number>(PSK_USED_PREFIX, body.fp);
      return Response.json({ used: v !== null });
    }

    if (url.pathname === "/__internal/psk-used-set" && req.method === "POST") {
      let body: { fp?: string; ttlSec?: number };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!body.fp) return new Response("missing fp", { status: 400 });
      const ttl = body.ttlSec ?? 60 * 60 * 24 * 7;
      await this.putExpiring(PSK_USED_PREFIX, body.fp, 1, ttl);
      return Response.json({ ok: true });
    }

    // ── Phase 7: revoked (jti + device) + 整合 auth-revoke-check 单 RPC ────────

    if (url.pathname === "/__internal/auth-revoke-check" && req.method === "POST") {
      // authBearer 热路径调用：原本 2 次 KV → 现在 1 次 RPC + 2 次 DO storage get
      let body: { jti?: string; deviceId?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      const [jtiVal, devVal] = await Promise.all([
        body.jti ? this.getExpiring<number>(REV_JTI_PREFIX, body.jti) : Promise.resolve(null),
        body.deviceId
          ? this.getExpiring<number>(REV_DEVICE_PREFIX, body.deviceId)
          : Promise.resolve(null),
      ]);
      return Response.json({
        jtiRevoked: jtiVal !== null,
        deviceRevoked: devVal !== null,
      });
    }

    if (url.pathname === "/__internal/revoke-jti" && req.method === "POST") {
      let body: { jti?: string; ttlSec?: number };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!body.jti) return new Response("missing jti", { status: 400 });
      const ttl = body.ttlSec ?? 60 * 60 * 24 * 7;
      await this.putExpiring(REV_JTI_PREFIX, body.jti, 1, ttl);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/__internal/revoke-device" && req.method === "POST") {
      let body: { deviceId?: string; ttlSec?: number };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!body.deviceId) return new Response("missing deviceId", { status: 400 });
      const ttl = body.ttlSec ?? 60 * 60 * 24 * 7;
      await this.putExpiring(REV_DEVICE_PREFIX, body.deviceId, 1, ttl);
      return Response.json({ ok: true });
    }

    // ── Phase 7: ratelimit / lockout (in-memory) ───────────────────────────────

    if (url.pathname === "/__internal/ratelimit-incr" && req.method === "POST") {
      let body: { kind?: string; ip?: string; max?: number; windowSec?: number };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!body.kind || !body.ip || typeof body.max !== "number" || typeof body.windowSec !== "number") {
        return new Response("missing kind/ip/max/windowSec", { status: 400 });
      }
      const result = this.checkAndIncrRateLimit(body.kind, body.ip, body.max, body.windowSec);
      return Response.json(result);
    }

    if (url.pathname === "/__internal/ratelimit-reset" && req.method === "POST") {
      let body: { kind?: string; ip?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!body.kind || !body.ip) {
        return new Response("missing kind/ip", { status: 400 });
      }
      this.resetRateLimit(body.kind, body.ip);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/__internal/lockout-check" && req.method === "POST") {
      let body: { ip?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!body.ip) return new Response("missing ip", { status: 400 });
      return Response.json({ locked: this.isLockedOut(body.ip) });
    }

    if (url.pathname === "/__internal/lockout-set" && req.method === "POST") {
      let body: { ip?: string; ttlSec?: number };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      if (!body.ip || typeof body.ttlSec !== "number") {
        return new Response("missing ip/ttlSec", { status: 400 });
      }
      this.setLockout(body.ip, body.ttlSec);
      return Response.json({ ok: true });
    }

    // ── WebSocket Upgrade ───────────────────────────────────────────────────────

    const upgrade = req.headers.get("Upgrade");
    if (upgrade !== "websocket") {
      return new Response("expected websocket", { status: 400 });
    }
    const role = url.searchParams.get("role");
    if (role !== "bridge" && role !== "browser") {
      return new Response("missing/invalid role", { status: 400 });
    }

    const pair = new WebSocketPair();
    const client = pair[0]!;
    const server = pair[1]!;
    server.accept();

    if (role === "bridge") {
      const name = url.searchParams.get("name") ?? "";
      if (!name || !DAEMON_NAME_RE.test(name)) {
        server.close(4002, "invalid daemon name");
        return new Response(null, { status: 101, webSocket: client });
      }

      const newRemoteAddr = req.headers.get("cf-connecting-ip") ?? "unknown";

      // 同名后连踢前一条
      const existing = this.daemons.get(name);
      if (existing) {
        const oldConnectedAt = existing.connectedAt;
        const oldRemoteAddr = existing.remoteAddr;
        try {
          existing.ws.close(4003, "daemon-replaced");
        } catch {
          // ignore
        }
        this.daemons.delete(name);
        // audit daemon-replaced with remote IP forensics
        void this.audit({
          ts: Date.now(),
          action: "daemon-replaced",
          deviceId: "<worker>",
          daemonName: name,
          meta: { name, oldConnectedAt, oldRemoteAddr, newRemoteAddr },
        });
      }

      // 注册新连接
      const daemonConn: DaemonConn = {
        ws: server,
        name,
        connectedAt: Date.now(),
        lastHeartbeat: Date.now(),
        remoteAddr: newRemoteAddr,
      };
      this.daemons.set(name, daemonConn);

      // 清除离线 grace 状态
      this.daemonOfflineSince.delete(name);
      const existingTimer = this.daemonOfflineTimers.get(name);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.daemonOfflineTimers.delete(name);
      }

      // 广播 daemon-online 给所有 browser
      this.broadcastAll(
        encodeFrame({ t: "daemon-online", daemonName: name, at: Date.now() }),
      );

      server.addEventListener("message", (ev) =>
        this.handleBridgeMessage(daemonConn, ev),
      );
      server.addEventListener("close", () => {
        // 仅当当前注册的是同一个 conn 时才处理（防止旧连接的 close 事件影响新连接）
        if (this.daemons.get(name) === daemonConn) {
          this.daemons.delete(name);
          const offlineAt = Date.now();
          this.daemonOfflineSince.set(name, offlineAt);

          // 广播 daemon-offline + grace 标志
          this.broadcastAll(
            encodeFrame({
              t: "daemon-offline",
              daemonName: name,
              at: offlineAt,
              grace: true,
            }),
          );

          // 5min grace 定时器：过期清空 sessionListByDaemon[name]
          const timer = setTimeout(() => {
            this.sessionListByDaemon.delete(name);
            this.daemonOfflineSince.delete(name);
            this.daemonOfflineTimers.delete(name);
          }, DAEMON_OFFLINE_GRACE_MS);
          this.daemonOfflineTimers.set(name, timer);
        }
      });
    } else {
      const deviceId = url.searchParams.get("deviceId") ?? "unknown";
      const label = url.searchParams.get("label") ?? "browser";
      const conn: BrowserConn = {
        ws: server,
        attachedSessions: new Set(),
        deviceId,
        label,
        connectedAt: Date.now(),
        lastSeen: Date.now(),
      };
      this.browsers.set(server, conn);
      server.addEventListener("message", (ev) =>
        this.handleBrowserMessage(conn, ev),
      );
      server.addEventListener("close", () => this.browsers.delete(server));
    }

    // 任何 WS 建立都确保 idle-scan alarm 已排上（幂等，不会重复 set）
    void this.ensureAlarmScheduled();

    return new Response(null, { status: 101, webSocket: client });
  }

  /** 幂等：仅在 alarm 还没排时调 setAlarm。alarm() 自重排，长跑期间保持周期化。 */
  private async ensureAlarmScheduled(): Promise<void> {
    const existing = await this.state.storage.getAlarm();
    if (existing === null) {
      await this.state.storage.setAlarm(Date.now() + IDLE_SCAN_INTERVAL_MS);
    }
  }

  /**
   * 周期性 idle 扫描。
   *   - daemon: lastHeartbeat 超 DAEMON_IDLE_TIMEOUT_MS → close 4010，daemon cloud-ws 自动重连
   *   - browser: lastSeen 超 BROWSER_IDLE_TIMEOUT_MS → close 4011，前端弹"空闲断开"+ 重连按钮
   * close 事件 handler 负责 Map 清理（daemon 还会触发 offline grace 链路）。
   * 任一 Map 非空就重排下次 alarm；都空了就不排，等下次 ws accept 时由 ensureAlarmScheduled 排。
   */
  async alarm(): Promise<void> {
    const now = Date.now();

    for (const [name, conn] of this.daemons) {
      if (now - conn.lastHeartbeat > DAEMON_IDLE_TIMEOUT_MS) {
        try {
          conn.ws.close(4010, "idle-timeout");
        } catch {
          // close 已经触发；忽略
        }
        void this.audit({
          ts: now,
          action: "daemon-idle-evicted",
          deviceId: "<worker>",
          daemonName: name,
          meta: { lastHeartbeat: conn.lastHeartbeat, idleMs: now - conn.lastHeartbeat },
        });
      }
    }

    for (const [ws, conn] of this.browsers) {
      if (now - conn.lastSeen > BROWSER_IDLE_TIMEOUT_MS) {
        try {
          conn.ws.close(4011, "idle-timeout");
        } catch {
          // ignore
        }
        // close handler 也会 delete，这里主动删一次防 close event 异步未触发期间的内存占用
        this.browsers.delete(ws);
      }
    }

    if (this.daemons.size > 0 || this.browsers.size > 0) {
      await this.state.storage.setAlarm(now + IDLE_SCAN_INTERVAL_MS);
    }
  }

  // ---------- daemon (bridge) -> browsers ----------
  private handleBridgeMessage(daemon: DaemonConn, ev: MessageEvent) {
    // 更新心跳时间
    daemon.lastHeartbeat = Date.now();

    const raw = String(ev.data);
    let frame: Frame;
    try {
      frame = decodeFrame(raw);
    } catch {
      return;
    }

    switch (frame.t) {
      case "data": {
        const sessionId = frame.sessionId;
        const bufKey = `${daemon.name}/${sessionId}`;
        const s = this.ensureSession(bufKey);
        s.seq++;
        // 注入 daemonName 后重新 encode
        const stamped: Frame = { ...frame, seq: s.seq, daemonName: daemon.name };
        const out = encodeFrame(stamped);
        this.appendBuffer(s, s.seq, out);
        this.broadcastTo(bufKey, out);
        return;
      }
      case "exit": {
        const outFrame: Frame = { ...frame, daemonName: daemon.name };
        this.broadcastAll(encodeFrame(outFrame));
        return;
      }
      case "session-list-result": {
        // 注入 daemonName + 存进 sessionListByDaemon
        const outFrame: Frame = { ...frame, daemonName: daemon.name };
        const encoded = encodeFrame(outFrame);
        // 存缓存（最新一条覆盖旧的）
        this.sessionListByDaemon.set(daemon.name, [encoded]);
        this.broadcastAll(encoded);
        return;
      }
      case "list-dirs-result":
      case "list-tmux-result":
      case "adopt-ok":
      case "adopt-fail":
      case "spawn-ok":
      case "spawn-fail":
      case "list-history-result":
      case "history-preview-result":
      case "resume-history-ok":
      case "resume-history-fail":
      case "live-chat-result":
      case "resume-dead-ok":
      case "resume-dead-fail": {
        // 注入 daemonName，广播给所有 browser（session 元数据变更）
        const outFrame: Frame = { ...frame, daemonName: daemon.name };
        this.broadcastAll(encodeFrame(outFrame));
        return;
      }
      case "attach-ok": {
        // attach-ok 是 session 级别的帧，只发给订阅了该 session 的 browser。
        // 注：handleBrowserMessage 已在本地合成 attach-ok，daemon 再转发过来的是
        // 双保险（含 snapshot 等额外字段），targeted fanout 避免跨 session 泄露。
        const bufKey = `${daemon.name}/${frame.sessionId}`;
        const outFrame: Frame = { ...frame, daemonName: daemon.name };
        this.broadcastTo(bufKey, encodeFrame(outFrame));
        return;
      }
      case "pong":
        // daemon pong 不需要转发给 browser
        return;
      default: {
        // 理论上不应抵达此处（所有已知帧类型均已枚举）。
        // 如遇协议扩展，用 JSON-level 注入 daemonName 后以类型安全方式重新 encode。
        const injected = injectDaemonName(raw, daemon.name);
        this.broadcastAll(injected);
        return;
      }
    }
  }

  // ---------- browser -> daemon ----------
  private handleBrowserMessage(conn: BrowserConn, ev: MessageEvent) {
    // bump lastSeen 在 decode 之前——哪怕是 garbage frame 也算"还活着"
    conn.lastSeen = Date.now();

    const raw = String(ev.data);
    let frame: Frame;
    try {
      frame = decodeFrame(raw);
    } catch {
      return;
    }

    // 浏览器 hello 不转发，本地回 hello-ok
    if (frame.t === "hello") {
      try {
        conn.ws.send(encodeFrame({ t: "hello-ok" }));
      } catch {
        // ignore
      }
      return;
    }
    if (frame.t === "ping") {
      try {
        conn.ws.send(encodeFrame({ t: "pong", ts: frame.ts }));
      } catch {
        // ignore
      }
      return;
    }

    if (frame.t === "attach") {
      const target = (frame as { targetDaemon?: string }).targetDaemon;
      if (!target) {
        this.sendError(conn, "missing targetDaemon");
        return;
      }
      const daemonConn = this.daemons.get(target);
      if (!daemonConn) {
        this.sendError(conn, `daemon offline: ${target}`);
        return;
      }

      const bufKey = `${target}/${frame.sessionId}`;
      conn.attachedSessions.add(bufKey);

      const s = this.sessions.get(bufKey);
      const ack: Frame = {
        t: "attach-ok",
        sessionId: frame.sessionId,
        seq: s ? s.seq : 0,
        daemonName: target,
      };
      try {
        conn.ws.send(encodeFrame(ack));
      } catch {
        // ignore
      }

      // replay ring buffer
      if (s) {
        for (const f of s.buffer) {
          try {
            conn.ws.send(f.raw);
          } catch {
            // ignore
          }
        }
      }

      // 也让 daemon 知道有人在 attach
      this.sendToDaemon(target, raw);

      // 如果有该 daemon 的 sessionList 缓存，replay 给 browser（避免 UI 空白）
      const cachedList = this.sessionListByDaemon.get(target);
      if (cachedList) {
        for (const listFrame of cachedList) {
          try {
            conn.ws.send(listFrame);
          } catch {
            // ignore
          }
        }
      }
      return;
    }

    if (frame.t === "detach") {
      const target = (frame as { targetDaemon?: string }).targetDaemon;
      if (target) {
        const bufKey = `${target}/${frame.sessionId}`;
        conn.attachedSessions.delete(bufKey);
      }
      this.forwardToDaemon(conn, frame, raw);
      return;
    }

    // 转给 daemon: session-list / list-dirs / spawn / kill / input / resize
    //   + history 三件套（list-history / history-preview / resume-history）
    //   + live-chat-tail（活会话的完整对话面板）
    //   + paste-image（图片粘贴 / 上传）
    //   + resume-dead（Phase D 一键 resume dead session）
    if (
      frame.t === "session-list" ||
      frame.t === "list-dirs" ||
      frame.t === "spawn" ||
      frame.t === "kill" ||
      frame.t === "input" ||
      frame.t === "resize" ||
      frame.t === "list-history" ||
      frame.t === "history-preview" ||
      frame.t === "resume-history" ||
      frame.t === "live-chat-tail" ||
      frame.t === "list-tmux" ||
      frame.t === "paste-image" ||
      frame.t === "resume-dead"
    ) {
      // audit high-risk actions before forwarding
      const target = (frame as { targetDaemon?: string }).targetDaemon;

      if (frame.t === "spawn") {
        void this.audit({
          ts: Date.now(),
          action: "spawn",
          deviceId: conn.deviceId,
          label: conn.label,
          daemonName: target,
          meta: {
            cli: frame.cli,
            cwd: frame.cwd,
            alias: frame.alias,
          },
        });
      } else if (frame.t === "kill") {
        void this.audit({
          ts: Date.now(),
          action: "kill",
          deviceId: conn.deviceId,
          sessionId: frame.sessionId,
          label: conn.label,
          daemonName: target,
        });
      }
      this.forwardToDaemon(conn, frame, raw);
      return;
    }

    if (frame.t === "force-kill") {
      const target = (frame as { targetDaemon?: string }).targetDaemon;
      void this.audit({
        ts: Date.now(),
        action: "force-kill",
        deviceId: conn.deviceId,
        sessionId: frame.sessionId,
        label: conn.label,
        daemonName: target,
      });
      this.forwardToDaemon(conn, frame, raw);
      return;
    }

    if (frame.t === "adopt") {
      const target = (frame as { targetDaemon?: string }).targetDaemon;
      void this.audit({
        ts: Date.now(),
        action: "adopt",
        deviceId: conn.deviceId,
        label: conn.label,
        daemonName: target,
        meta: {
          tmuxName: frame.tmuxName,
          cli: frame.cli,
          alias: frame.alias,
        },
      });
      this.forwardToDaemon(conn, frame, raw);
      return;
    }
  }

  /**
   * 路由帧到指定 daemon，强制要求 targetDaemon 存在。
   * 未带 targetDaemon 或 daemon offline 时发 error 帧给 browser。
   */
  private forwardToDaemon(conn: BrowserConn, frame: Frame, raw: string) {
    const target = (frame as { targetDaemon?: string }).targetDaemon;
    if (!target) {
      this.sendError(conn, "missing targetDaemon");
      return;
    }
    if (!this.daemons.has(target)) {
      this.sendError(conn, `daemon offline: ${target}`);
      return;
    }
    this.sendToDaemon(target, raw);
  }

  /** 发送到指定 daemon，忽略错误。 */
  private sendToDaemon(name: string, raw: string) {
    const conn = this.daemons.get(name);
    if (conn && conn.ws.readyState === WebSocket.OPEN) {
      try {
        conn.ws.send(raw);
      } catch {
        // ignore
      }
    }
  }

  /** 向 browser 发 error 帧。 */
  private sendError(conn: BrowserConn, message: string) {
    try {
      conn.ws.send(encodeFrame({ t: "error", message }));
    } catch {
      // ignore
    }
  }

  /** 广播给订阅了指定 bufKey（"<daemonName>/<sessionId>"）的浏览器。 */
  private broadcastTo(bufKey: string, raw: string) {
    for (const conn of this.browsers.values()) {
      if (!conn.attachedSessions.has(bufKey)) continue;
      try {
        conn.ws.send(raw);
      } catch {
        // closed; close handler will clean
      }
    }
  }

  /** 广播给所有浏览器（用于 session 元数据变更 + daemon online/offline）。 */
  private broadcastAll(raw: string) {
    for (const conn of this.browsers.values()) {
      try {
        conn.ws.send(raw);
      } catch {
        // ignore
      }
    }
  }

  private ensureSession(bufKey: string): PerSession {
    let s = this.sessions.get(bufKey);
    if (!s) {
      s = { seq: 0, buffer: [], bufferBytes: 0 };
      this.sessions.set(bufKey, s);
    }
    return s;
  }

  private appendBuffer(s: PerSession, seq: number, raw: string) {
    const size = raw.length;
    s.buffer.push({ seq, raw, size });
    s.bufferBytes += size;
    while (s.bufferBytes > RING_BUFFER_BYTES_PER_SESSION && s.buffer.length > 1) {
      const oldest = s.buffer.shift()!;
      s.bufferBytes -= oldest.size;
    }
  }
}
