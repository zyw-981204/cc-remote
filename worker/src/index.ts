/**
 * cc-remote Worker (workers.dev 免费子域上跑)
 *
 * Endpoints:
 *   GET  /                       landing
 *   POST /devices/approve        {code, label} -> {token, deviceId, jti}
 *                                code 可以是：APPROVE_PSK（兜底）或一次性短码（pending-code）
 *   POST /bridge/issue-code      BRIDGE_TOKEN -> {code, ttl: 300}（一次性短码，5min）
 *   POST /ws-ticket              bearer JWT -> {ticket, ttl: 60}（一次性，60s TTL）
 *   POST /devices/me/revoke      bearer JWT -> 把当前 token 的 jti 加入 revoked KV
 *   GET  /ws/browser?ticket=<t>  浏览器 WS（不再带 JWT，只带一次性 ticket）
 *   GET  /ws/bridge?bt=<token>   daemon WS -> SessionDO
 *
 * 鉴权硬化：
 *   - WS ticket 机制：JWT 不再进 WS URL
 *   - JWT TTL 7d + jti + revocation KV
 *   - /devices/approve 限速 + lockout
 *   - APPROVE_PSK 一次性（sha256 prefix 记 used）
 *
 * CORS：Pages 域跨域调 workers.dev，必须返回 CORS header。
 */
import { signJwt, verifyJwt, sha256Hex, type JwtPayload } from "./auth";
import type { Env } from "./env";
import type { AuditEvent } from "./audit-store";
export { SessionDO } from "./session-do";

// ratelimit / lockout 参数
const APPROVE_RATELIMIT_MAX = 5; // 同 IP 60 秒内允许的失败次数
const APPROVE_RATELIMIT_WINDOW = 60; // 秒
const APPROVE_LOCKOUT_TTL = 15 * 60; // 失败超阈值后锁 15 分钟
const TICKET_TTL = 300; // WS ticket 一次性，5 分钟过期（给慢速设备 / paused tab 留余量）
const JWT_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 天（单人工具 UX 优先；如要更短自行调）
const REVOKED_TTL_SECONDS = JWT_TTL_SECONDS; // revoked 标记跟 token 共存
const PSK_USED_TTL_SECONDS = 60 * 60 * 24 * 7; // PSK used 标记独立 7 天（不依赖 JWT TTL，避免改 JWT TTL 时 PSK 过早复用）

// /bridge/issue-code：一次性短码参数
const ISSUE_CODE_TTL = 300; // 短码 5 分钟过期
const ISSUE_CODE_RATELIMIT_MAX = 10; // 同 IP 60 秒内允许的请求次数
const ISSUE_CODE_RATELIMIT_WINDOW = 60; // 秒

// Phase 7: 设备注册表已迁 DO storage；30d KV TTL 概念退场（DO storage 长期持有，
// 用户 kick 才删；如果将来需要 GC 不活跃设备走单独 cleanup endpoint）。

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    // 任意 OPTIONS 都返回 preflight 通过
    if (req.method === "OPTIONS") {
      return preflight(req, env);
    }

    if (path === "/" || path === "/health") {
      return withCors(req, env, new Response("cc-remote worker ok", { status: 200 }));
    }

    // 浏览器侧 WS：一次性 ticket
    if (path === "/ws/browser") {
      return handleBrowserWs(req, url, env);
    }

    // daemon 侧 WS：bridge token
    if (path === "/ws/bridge") {
      return handleBridgeWs(req, url, env);
    }

    // 设备绑定
    if (path === "/devices/approve" && req.method === "POST") {
      return handleApprove(req, env);
    }

    // daemon 发起：用 bridge token 换一次性短码（5 分钟，给浏览器/手机临时绑定用）
    if (path === "/bridge/issue-code" && req.method === "POST") {
      return handleIssueCode(req, env);
    }

    // 拿 WS 一次性 ticket
    if (path === "/ws-ticket" && req.method === "POST") {
      return handleWsTicket(req, env);
    }

    // 吊销当前 token（"踢自己"，简化版不接 D1）
    if (path === "/devices/me/revoke" && req.method === "POST") {
      return handleRevokeSelf(req, env);
    }

    // 续期当前 token（不 revoke 旧 jti，多设备友好）
    if (path === "/token/refresh" && req.method === "POST") {
      return handleTokenRefresh(req, env);
    }

    // 设备管理：列表 / 踢人
    if (path === "/devices" && req.method === "GET") {
      return handleListDevices(req, env);
    }
    const kickMatch = path.match(/^\/devices\/([^/]+)\/kick$/);
    if (kickMatch && req.method === "POST") {
      return handleKickDevice(req, env, kickMatch[1]!);
    }

    if (path === "/audit" && req.method === "GET") {
      return handleListAudit(req, url, env);
    }

    if (path === "/daemons" && req.method === "GET") {
      return handleListDaemons(req, env);
    }

    return withCors(req, env, new Response("not found", { status: 404 }));
  },
} satisfies ExportedHandler<Env>;

/**
 * 单 DO 架构：所有 WS 都路由到同一个 DO 实例（命名 "main"）。
 * DO 内部按 frame.sessionId 路由帧。
 */
const DO_NAME = "main";

/** 拿主 DO stub（所有 worker → DO 调用都走这里）。 */
function getDoStub(env: Env): DurableObjectStub {
  const id = env.SESSION_DO.idFromName(DO_NAME);
  return env.SESSION_DO.get(id);
}

/** 设备注册表的 DO storage value 结构（也是 KV legacy value 结构）。 */
interface DeviceRecord {
  deviceId: string;
  label: string;
  createdAt: number; // ms epoch
  lastSeen: number; // ms epoch
}

/**
 * 向 DO 写一条 audit（DO storage 是 audit 的唯一存储源）。
 *
 * 失败不抛 —— audit 是辅助路径，不该阻塞主流程。fire-and-forget 的 caller 用
 * `void auditViaDO(...)`。
 */
async function auditViaDO(env: Env, event: AuditEvent): Promise<void> {
  try {
    await doRpc(env, "/__internal/audit-add", event);
  } catch (e) {
    console.error("auditViaDO failed", e);
  }
}

// ── Phase 7: 通用 DO RPC helper + per-endpoint thin wrappers ──────────────────

/**
 * 调一个 DO POST endpoint，body 是 JSON，return parsed JSON。
 * 调用失败 / non-2xx 会抛 —— 让上层决定怎么处理（关键路径 throw，辅助路径 try-catch）。
 */
async function doRpc<TReq, TResp>(
  env: Env,
  path: string,
  body: TReq,
): Promise<TResp> {
  const stub = getDoStub(env);
  const resp = await stub.fetch("https://do" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`DO RPC ${path} failed: ${resp.status} ${text}`);
  }
  return (await resp.json()) as TResp;
}

/** GET 版本：path 自带 query string。 */
async function doRpcGet<TResp>(env: Env, path: string): Promise<TResp> {
  const stub = getDoStub(env);
  const resp = await stub.fetch("https://do" + path);
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`DO RPC GET ${path} failed: ${resp.status} ${text}`);
  }
  return (await resp.json()) as TResp;
}

// 短期 token / 限流 helpers
const putTicket = (env: Env, ticket: string, deviceId: string, ttlSec: number) =>
  doRpc<{ ticket: string; deviceId: string; ttlSec: number }, { ok: true }>(
    env,
    "/__internal/ticket-put",
    { ticket, deviceId, ttlSec },
  );

const consumeTicket = (env: Env, ticket: string) =>
  doRpc<{ ticket: string }, { deviceId: string | null }>(env, "/__internal/ticket-consume", {
    ticket,
  });

const putPendingCode = (env: Env, code: string, ttlSec: number) =>
  doRpc<{ code: string; ttlSec: number }, { ok: true }>(
    env,
    "/__internal/pending-code-put",
    { code, ttlSec },
  );

const consumePendingCode = (env: Env, code: string) =>
  doRpc<{ code: string }, { hit: boolean }>(env, "/__internal/pending-code-consume", { code });

const ratelimitIncr = (
  env: Env,
  kind: string,
  ip: string,
  max: number,
  windowSec: number,
) =>
  doRpc<
    { kind: string; ip: string; max: number; windowSec: number },
    { count: number; blocked: boolean }
  >(env, "/__internal/ratelimit-incr", { kind, ip, max, windowSec });

const ratelimitReset = (env: Env, kind: string, ip: string) =>
  doRpc<{ kind: string; ip: string }, { ok: true }>(env, "/__internal/ratelimit-reset", {
    kind,
    ip,
  });

const lockoutCheck = (env: Env, ip: string) =>
  doRpc<{ ip: string }, { locked: boolean }>(env, "/__internal/lockout-check", { ip });

const lockoutSet = (env: Env, ip: string, ttlSec: number) =>
  doRpc<{ ip: string; ttlSec: number }, { ok: true }>(env, "/__internal/lockout-set", {
    ip,
    ttlSec,
  });

const pskUsedCheck = (env: Env, fp: string) =>
  doRpc<{ fp: string }, { used: boolean }>(env, "/__internal/psk-used-check", { fp });

const pskUsedSet = (env: Env, fp: string, ttlSec: number) =>
  doRpc<{ fp: string; ttlSec: number }, { ok: true }>(env, "/__internal/psk-used-set", {
    fp,
    ttlSec,
  });

const authRevokeCheck = (env: Env, jti: string, deviceId: string) =>
  doRpc<
    { jti: string; deviceId: string },
    { jtiRevoked: boolean; deviceRevoked: boolean }
  >(env, "/__internal/auth-revoke-check", { jti, deviceId });

const revokeJti = (env: Env, jti: string, ttlSec: number) =>
  doRpc<{ jti: string; ttlSec: number }, { ok: true }>(env, "/__internal/revoke-jti", {
    jti,
    ttlSec,
  });

const revokeDevice = (env: Env, deviceId: string, ttlSec: number) =>
  doRpc<{ deviceId: string; ttlSec: number }, { ok: true }>(
    env,
    "/__internal/revoke-device",
    { deviceId, ttlSec },
  );

// devices
const putDevice = (env: Env, rec: DeviceRecord) =>
  doRpc<DeviceRecord, { ok: true }>(env, "/__internal/device-put", rec);

const getDevice = (env: Env, id: string) =>
  doRpcGet<{ device: DeviceRecord | null }>(
    env,
    "/__internal/device-get?id=" + encodeURIComponent(id),
  );

const deleteDevice = (env: Env, id: string) =>
  doRpc<{ id: string }, { ok: true }>(env, "/__internal/device-delete", { id });

async function handleBrowserWs(req: Request, url: URL, env: Env): Promise<Response> {
  const ticket = url.searchParams.get("ticket") ?? "";
  if (!ticket) return Response.json({ error: "missing-ticket" }, { status: 401 });

  // 一次性消费 ticket（DO storage 内部 get + delete）
  let deviceId: string;
  try {
    const { deviceId: did } = await consumeTicket(env, ticket);
    if (!did) return Response.json({ error: "expired-ticket" }, { status: 401 });
    deviceId = did;
  } catch (e) {
    console.error("consumeTicket failed", e);
    return Response.json({ error: "ticket-consume-failed" }, { status: 500 });
  }

  // 取设备 label（管理界面用）。读不到 fallback "browser"。
  let label = "browser";
  try {
    const { device } = await getDevice(env, deviceId);
    if (device?.label) label = device.label;
  } catch {
    // ignore
  }

  const stub = getDoStub(env);
  const doUrl = new URL(req.url);
  doUrl.searchParams.set("role", "browser");
  doUrl.searchParams.set("deviceId", deviceId);
  doUrl.searchParams.set("label", label);
  return stub.fetch(doUrl.toString(), req);
}

async function handleBridgeWs(req: Request, url: URL, env: Env): Promise<Response> {
  if (!verifyBridgeToken(req, url, env)) {
    return new Response("unauthorized", { status: 401 });
  }
  const stub = getDoStub(env);
  const doUrl = new URL(req.url);
  doUrl.searchParams.set("role", "bridge");
  return stub.fetch(doUrl.toString(), req);
}

/**
 * 校验 daemon 侧的 BRIDGE_TOKEN（header 或 ?bt= query）。
 * 用 constantTimeEqual 防 timing attack。
 */
function verifyBridgeToken(req: Request, url: URL, env: Env): boolean {
  const bridgeToken = req.headers.get("X-Bridge-Token") ?? url.searchParams.get("bt") ?? "";
  if (!bridgeToken || !env.BRIDGE_TOKEN) return false;
  return constantTimeEqual(bridgeToken, env.BRIDGE_TOKEN);
}

/**
 * 用 BRIDGE_TOKEN 换一次性短码：daemon 持有 BRIDGE_TOKEN，CLI 工具调这个接口
 * 拿一个 5 分钟一次性短码（8 位大写 A-Z0-9），用户在 /approve?code=<短码> 走绑定流程。
 *
 * 安全：
 *   - 必须带正确 BRIDGE_TOKEN（header 或 ?bt=）
 *   - IP ratelimit 防止 token 泄漏后暴破
 */
async function handleIssueCode(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (!verifyBridgeToken(req, url, env)) {
    return withCors(req, env, new Response("unauthorized", { status: 401 }));
  }

  // IP ratelimit（bridge token 知道的人少，但泄漏后 8 位短码 ≈ 2^40 不是无穷大）
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
  const { blocked } = await ratelimitIncr(
    env,
    "issue",
    ip,
    ISSUE_CODE_RATELIMIT_MAX,
    ISSUE_CODE_RATELIMIT_WINDOW,
  );
  if (blocked) {
    return withCors(
      req,
      env,
      new Response("too many requests", {
        status: 429,
        headers: { "Retry-After": String(ISSUE_CODE_RATELIMIT_WINDOW) },
      }),
    );
  }

  // 生成 8 位 A-Z 0-9 短码（uuid 前 8 字符 + uppercase，去掉 '-'）
  const raw = crypto.randomUUID().replace(/-/g, "");
  const code = raw.slice(0, 8).toUpperCase();
  await putPendingCode(env, code, ISSUE_CODE_TTL);
  return withCors(req, env, Response.json({ code, ttl: ISSUE_CODE_TTL }));
}

export type AuthBearerResult =
  | { ok: true; payload: JwtPayload }
  | {
      ok: false;
      reason:
        | "missing-token"
        | "malformed"
        | "invalid-signature"
        | "expired"
        | "wrong-scope"
        | "jti-revoked"
        | "device-revoked";
    };

/**
 * 取 bearer JWT 并完整校验（签名 + alg + exp + scope + revoked）。
 *
 * revoke 两个维度：
 *   - `revoked:<jti>`：只踢这一个 token（/devices/me/revoke）
 *   - `revoked:device:<sub>`：踢整个设备（/devices/:id/kick），即便他续了新 jti 也拒
 *
 * Phase 7 优化：原本 2 次 KV get → 现在 1 次 DO RPC（DO 内部并发 2 次 storage get）。
 */
async function authBearer(req: Request, env: Env): Promise<AuthBearerResult> {
  const h = req.headers.get("Authorization") ?? "";
  if (!h.toLowerCase().startsWith("bearer ")) return { ok: false, reason: "missing-token" };
  const token = h.slice(7).trim();
  const jwtResult = await verifyJwt(token, env.JWT_SECRET);
  if (!jwtResult.ok) return { ok: false, reason: jwtResult.reason };
  const { payload } = jwtResult;
  if (!payload.jti) return { ok: false, reason: "malformed" };
  let jtiRevoked = false;
  let deviceRevoked = false;
  try {
    const r = await authRevokeCheck(env, payload.jti, payload.sub);
    jtiRevoked = r.jtiRevoked;
    deviceRevoked = r.deviceRevoked;
  } catch (e) {
    // DO 不可用 fail-closed：宁可短暂拒绝也不能放行被吊销的 token。
    console.error("authRevokeCheck failed", e);
    return { ok: false, reason: "jti-revoked" };
  }
  if (jtiRevoked) return { ok: false, reason: "jti-revoked" };
  if (deviceRevoked) return { ok: false, reason: "device-revoked" };
  return { ok: true, payload };
}

async function handleWsTicket(req: Request, env: Env): Promise<Response> {
  const result = await authBearer(req, env);
  if (!result.ok) return withCors(req, env, Response.json({ error: result.reason }, { status: 401 }));
  const ticket = crypto.randomUUID();
  await putTicket(env, ticket, result.payload.sub, TICKET_TTL);
  // bump 设备 lastSeen，让活跃设备永不"过期消失"（Phase 7: 没真的 TTL，只是 metadata）
  await bumpDeviceLastSeen(env, result.payload.sub);
  return withCors(req, env, Response.json({ ticket, ttl: TICKET_TTL }));
}

async function handleRevokeSelf(req: Request, env: Env): Promise<Response> {
  const result = await authBearer(req, env);
  if (!result.ok) return withCors(req, env, Response.json({ error: result.reason }, { status: 401 }));
  await revokeJti(env, result.payload.jti, REVOKED_TTL_SECONDS);
  return withCors(req, env, Response.json({ revoked: true, jti: result.payload.jti }));
}

/**
 * 续期当前 token：保留原 deviceId(sub) + scope，签发新 jti / 新 exp。
 * 不 revoke 旧 jti —— 多设备友好（spec § 决策 B）：用户其他设备的旧 token
 * 在自然 exp 前依然可用，不会被这台设备的续期请求踢下线。
 */
async function handleTokenRefresh(req: Request, env: Env): Promise<Response> {
  const result = await authBearer(req, env);
  if (!result.ok) {
    return withCors(req, env, Response.json({ error: result.reason }, { status: 401 }));
  }
  const { payload } = result;
  const now = Math.floor(Date.now() / 1000);
  const exp = now + JWT_TTL_SECONDS;
  const newJti = crypto.randomUUID();
  const token = await signJwt(
    {
      sub: payload.sub,
      jti: newJti,
      iat: now,
      exp,
      scope: payload.scope ?? ["browser"],
    },
    env.JWT_SECRET,
  );
  await auditViaDO(env, {
    ts: Date.now(),
    action: "token-refresh",
    deviceId: payload.sub,
  });
  return withCors(
    req,
    env,
    Response.json({ token, deviceId: payload.sub, jti: newJti, exp }),
  );
}

async function handleApprove(req: Request, env: Env): Promise<Response> {
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";

  // 1. 先查 lockout（DO in-memory，重启重置 acceptable）
  const { locked } = await lockoutCheck(env, ip);
  if (locked) {
    return withCors(
      req,
      env,
      new Response("too many attempts, locked out", {
        status: 429,
        headers: { "Retry-After": String(APPROVE_LOCKOUT_TTL) },
      }),
    );
  }

  type Body = { code: string; label?: string };
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return withCors(req, env, new Response("invalid json", { status: 400 }));
  }
  if (!body.code) {
    return withCors(req, env, new Response("missing code", { status: 400 }));
  }

  const inputCode = body.code.trim();

  // 2. 先查一次性短码 pending-code（由 /bridge/issue-code 颁发，5min TTL）
  //    命中 → 直接签 JWT；miss → fallthrough 到 PSK 比对
  //    miss 不增 ratelimit：短码格式跟 PSK 不一样，用户可能就是输错；
  //    真要暴破要么是短码（pending-code 命中即一次消费）要么是 PSK（已有 ratelimit）
  const { hit: pendingHit } = await consumePendingCode(env, inputCode.toUpperCase());
  if (pendingHit) {
    // 一次性消费已在 DO 内完成；清 ratelimit 计数
    await ratelimitReset(env, "approve", ip);
    const approveResp = await issueDeviceToken(env, body.label);
    // clone to read json without consuming body, then re-wrap
    const approveData = await approveResp.clone().json() as { deviceId: string; label: string };
    await auditViaDO(env, {
      ts: Date.now(),
      action: "approve",
      deviceId: approveData.deviceId,
      label: approveData.label,
      meta: { method: "one-time-code" },
    });
    return withCors(req, env, approveResp);
  }

  // 3. constantTimeEqual 比对 PSK
  if (!constantTimeEqual(inputCode, env.APPROVE_PSK)) {
    // 失败：原子 incr。超 max 触发 lockout（DO 内 incr 已 cap 在 max，超后不再 +1）
    const { blocked } = await ratelimitIncr(
      env,
      "approve",
      ip,
      APPROVE_RATELIMIT_MAX,
      APPROVE_RATELIMIT_WINDOW,
    );
    if (blocked) {
      await lockoutSet(env, ip, APPROVE_LOCKOUT_TTL);
      return withCors(
        req,
        env,
        new Response("too many attempts", {
          status: 429,
          headers: { "Retry-After": String(APPROVE_RATELIMIT_WINDOW) },
        }),
      );
    }
    return withCors(req, env, new Response("invalid code", { status: 401 }));
  }

  // 4. PSK 正确：先查是否已用过（一次性）
  // 用 sha256 hex 前 12 字符当 fingerprint，避免把 secret 明文存
  const pskFp = (await sha256Hex(env.APPROVE_PSK)).slice(0, 12);
  const { used } = await pskUsedCheck(env, pskFp);
  if (used) {
    // 这里不增 ratelimit 计数：PSK 是对的，只是已经用过；避免锁掉真正持有 PSK 的人
    return withCors(
      req,
      env,
      new Response("psk already used, please reset", { status: 401 }),
    );
  }

  // 5. 成功：清空该 IP 的 ratelimit 计数；标记 PSK used
  await ratelimitReset(env, "approve", ip);
  await pskUsedSet(env, pskFp, PSK_USED_TTL_SECONDS);

  // 6. 签 JWT
  const pskResp = await issueDeviceToken(env, body.label);
  const pskData = await pskResp.clone().json() as { deviceId: string; label: string };
  await auditViaDO(env, {
    ts: Date.now(),
    action: "approve",
    deviceId: pskData.deviceId,
    label: pskData.label,
    meta: { method: "psk" },
  });
  return withCors(req, env, pskResp);
}

/**
 * 签发设备 JWT（pending-code 命中 / PSK 命中都走这里）。
 *
 * 同时往 DO storage 写设备注册表（用于 /devices 列表）。注册表只是元数据，
 * 不当鉴权事实源（鉴权仍是 JWT 签名 + revoked check）。
 */
async function issueDeviceToken(env: Env, label?: string): Promise<Response> {
  const deviceId = crypto.randomUUID();
  const jti = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const finalLabel = label ?? "browser";
  const token = await signJwt(
    {
      sub: deviceId,
      jti,
      iat: now,
      exp: now + JWT_TTL_SECONDS,
      scope: ["browser"],
    },
    env.JWT_SECRET,
  );
  const rec: DeviceRecord = {
    deviceId,
    label: finalLabel,
    createdAt: Date.now(),
    lastSeen: Date.now(),
  };
  // Phase 7: DO storage 是唯一源（同步写 storage + cache）
  await putDevice(env, rec);
  return Response.json({ token, deviceId, jti, label: finalLabel });
}

/**
 * 每次 /ws-ticket 调一下：
 *   - 已有注册表条目 → bump lastSeen
 *   - 没条目（旧设备，本特性上线前绑的）→ lazy 创建一条 "browser (旧)"
 *     这样用户在 /devices 页面能立刻看到所有活跃设备，不用等重绑。
 *
 * Phase 7: 直接走 DO storage（getDevice + putDevice），cache 同步更新。
 * 不再有 "bust cache" 概念 —— cache 是真源，写一条就在了。
 */
async function bumpDeviceLastSeen(env: Env, deviceId: string): Promise<void> {
  try {
    const { device } = await getDevice(env, deviceId);
    if (device) {
      device.lastSeen = Date.now();
      await putDevice(env, device);
      return;
    }
    // lazy 注册：没 label 可读，默认 "browser (旧)"，用户可以看到再决定要不要踢
    const fresh: DeviceRecord = {
      deviceId,
      label: "browser (旧)",
      createdAt: Date.now(),
      lastSeen: Date.now(),
    };
    await putDevice(env, fresh);
  } catch (e) {
    // 不影响 ws-ticket 主流程
    console.error("bumpDeviceLastSeen failed", e);
  }
}

/**
 * GET /devices —— 列出所有有注册表条目的设备，附带在线状态。
 * 单人工具：任何持 bearer JWT 的设备都能看 + 踢。
 *
 * Phase 6: forward 到 DO `/__internal/devices`，DO 用 in-memory cache（1h TTL）
 * 取代每次访问都跑 KV list。active set 也由 DO 内 `browsers` Map 算实时。
 */
async function handleListDevices(req: Request, env: Env): Promise<Response> {
  const authResult = await authBearer(req, env);
  if (!authResult.ok) return withCors(req, env, Response.json({ error: authResult.reason }, { status: 401 }));
  const { payload } = authResult;

  const stub = getDoStub(env);
  const doUrl = new URL("https://do/__internal/devices");
  doUrl.searchParams.set("currentDeviceId", payload.sub);
  const resp = await stub.fetch(doUrl.toString());
  const data = await resp.json();
  return withCors(req, env, Response.json(data));
}

/**
 * POST /devices/:id/kick —— 把指定 deviceId 踢下线：
 *   1. 写 `revoked:device:<id>` → 后续他续期/拿 ws-ticket 全 401
 *   2. 调 DO 强关该 deviceId 的所有活跃 WS
 *   3. 删 `device:<id>` 注册表条目（管理界面立刻就消失）
 */
async function handleKickDevice(
  req: Request,
  env: Env,
  targetId: string,
): Promise<Response> {
  const authResult = await authBearer(req, env);
  if (!authResult.ok) return withCors(req, env, Response.json({ error: authResult.reason }, { status: 401 }));
  const { payload } = authResult;

  // 1. 设备级 revoke（DO storage，TTL = JWT TTL）
  await revokeDevice(env, targetId, REVOKED_TTL_SECONDS);

  // 2. 让 DO 强关连着的 WS
  let kicked = 0;
  try {
    const stub = getDoStub(env);
    const resp = await stub.fetch(
      "https://do/__internal/kick?deviceId=" + encodeURIComponent(targetId),
      { method: "POST" },
    );
    if (resp.ok) {
      const data = await resp.json() as { kicked: number };
      kicked = data.kicked;
    }
  } catch {
    // ignore
  }

  // 3. 删注册表（DO storage + cache 同步）
  await deleteDevice(env, targetId);

  await auditViaDO(env, {
    ts: Date.now(),
    action: "kick",
    deviceId: payload.sub,
    meta: { targetDeviceId: targetId, kicked },
  });

  return withCors(req, env, Response.json({ ok: true, deviceId: targetId, kicked }));
}

async function handleListAudit(req: Request, url: URL, env: Env): Promise<Response> {
  const authResult = await authBearer(req, env);
  if (!authResult.ok) return withCors(req, env, Response.json({ error: authResult.reason }, { status: 401 }));

  const rawLimit = parseInt(url.searchParams.get("limit") ?? "100", 10);
  const limit = Math.min(isNaN(rawLimit) ? 100 : rawLimit, 200);
  const cursor = url.searchParams.get("cursor") ?? "";

  // Phase 6: forward 到 DO storage（KV path 仅迁移用，不再被读）
  const stub = getDoStub(env);
  const doUrl = new URL("https://do/__internal/audit-list");
  doUrl.searchParams.set("limit", String(limit));
  if (cursor) doUrl.searchParams.set("cursor", cursor);
  const resp = await stub.fetch(doUrl.toString());
  const data = await resp.json();
  return withCors(req, env, Response.json(data));
}

/**
 * GET /daemons —— 返回当前在线 + grace 内离线的 daemon 列表。
 * bearer JWT 鉴权（同浏览器访问其他 API 的方式一致）。
 */
async function handleListDaemons(req: Request, env: Env): Promise<Response> {
  const authResult = await authBearer(req, env);
  if (!authResult.ok)
    return withCors(req, env, Response.json({ error: authResult.reason }, { status: 401 }));

  const stub = getDoStub(env);
  const resp = await stub.fetch("https://do/__internal/daemons");
  const data = await resp.json();
  return withCors(req, env, Response.json(data));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * 校验 Origin 是否在 ALLOWED_ORIGINS（逗号分隔）里。
 * 不在白名单返回 null，调用方决定是否退化为不带 CORS header（同源调用没事）。
 */
function allowedOrigin(req: Request, env: Env): string | null {
  const origin = req.headers.get("Origin");
  if (!origin) return null;
  const list = env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
  if (list.includes("*")) return origin;
  return list.includes(origin) ? origin : null;
}

function preflight(req: Request, env: Env): Response {
  const origin = allowedOrigin(req, env);
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers":
      req.headers.get("Access-Control-Request-Headers") ?? "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  return new Response(null, { status: 204, headers });
}

function withCors(req: Request, env: Env, resp: Response): Response {
  const origin = allowedOrigin(req, env);
  if (!origin) return resp;
  const h = new Headers(resp.headers);
  h.set("Access-Control-Allow-Origin", origin);
  h.set("Vary", "Origin");
  return new Response(resp.body, { status: resp.status, headers: h });
}
