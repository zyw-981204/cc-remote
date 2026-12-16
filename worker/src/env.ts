export interface Env {
  SESSION_DO: DurableObjectNamespace;
  // DB?: D1Database; // P1+
  // Phase 8: 所有持久化数据都在 SESSION_DO 的 state.storage 内（无外部存储绑定）。
  JWT_SECRET: string; // wrangler secret put JWT_SECRET
  BRIDGE_TOKEN: string; // wrangler secret put BRIDGE_TOKEN  (daemon ↔ Worker)
  APPROVE_PSK: string; // wrangler secret put APPROVE_PSK    (browser ↔ Worker /approve)
  ALLOWED_ORIGINS: string;
}
