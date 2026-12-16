/**
 * 极简 JWT (HS256) 实现，给浏览器侧 bearer token 用。
 * Worker 没有自带 JWT 库，crypto.subtle 写一个 ~50 行。
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64urlEncode(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const norm = s.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(norm);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export interface JwtPayload {
  sub: string; // device id
  jti: string; // JWT id，用于 revocation 查询（KV: revoked:<jti>）
  iat: number;
  exp?: number;
  scope?: string[];
}

export async function signJwt(payload: JwtPayload, secret: string): Promise<string> {
  const header = b64urlEncode(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const data = `${header}.${body}`;
  const key = await importKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return `${data}.${b64urlEncode(sig)}`;
}

export type VerifyJwtResult =
  | { ok: true; payload: JwtPayload }
  | { ok: false; reason: "malformed" | "invalid-signature" | "expired" | "wrong-scope" };

/**
 * 校验 JWT：
 *   - HMAC 签名
 *   - header.alg === "HS256" 且 header.typ === "JWT"（防 alg=none / 算法替换攻击）
 *   - exp 未过期
 *   - scope 必须包含 "browser"（防止 future scope 误用，比如发到 bridge 接口）
 *
 * 注意：不在此处查 revoked KV，由调用方做（保持 verifyJwt 纯函数语义）。
 */
export async function verifyJwt(token: string, secret: string): Promise<VerifyJwtResult> {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  const [h, b, s] = parts as [string, string, string];
  const data = `${h}.${b}`;

  // 显式校验 header.alg / header.typ
  let header: { alg?: string; typ?: string };
  try {
    header = JSON.parse(dec.decode(b64urlDecode(h))) as { alg?: string; typ?: string };
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (header.alg !== "HS256" || header.typ !== "JWT") return { ok: false, reason: "malformed" };

  const key = await importKey(secret);
  const sigOk = await crypto.subtle.verify("HMAC", key, b64urlDecode(s), enc.encode(data));
  if (!sigOk) return { ok: false, reason: "invalid-signature" };

  let payload: JwtPayload;
  try {
    payload = JSON.parse(dec.decode(b64urlDecode(b))) as JwtPayload;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) {
    return { ok: false, reason: "expired" };
  }
  if (!payload.scope || !payload.scope.includes("browser")) {
    return { ok: false, reason: "wrong-scope" };
  }
  return { ok: true, payload };
}

/**
 * sha256 hex（用于 PSK 指纹，避免直接把 secret 当 key 写 KV）。
 * 返回完整 64 字符 hex；调用方需要 prefix 自己切。
 */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(input));
  const bytes = new Uint8Array(digest);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}
