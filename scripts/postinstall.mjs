#!/usr/bin/env node
/**
 * 修复 Bun extract npm tarball 时丢失的 spawn-helper exec bit。
 * 该问题只影响 Bun install，Node/pnpm/npm install 不需要这步。
 * 但 root 用 Bun workspaces 装依赖，所以兜底处理。
 */
import { chmodSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

const targets = [
  "node_modules/.bun/node-pty@1.1.0/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
  "node_modules/.bun/node-pty@1.1.0/node_modules/node-pty/prebuilds/darwin-x64/spawn-helper",
  "node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
  "node_modules/node-pty/prebuilds/darwin-x64/spawn-helper",
];

let fixed = 0;
for (const rel of targets) {
  const p = join(process.cwd(), rel);
  if (!existsSync(p)) continue;
  const mode = statSync(p).mode;
  if ((mode & 0o111) === 0) {
    chmodSync(p, mode | 0o755);
    console.log("chmod +x", rel);
    fixed++;
  }
}
if (fixed === 0) {
  console.log("postinstall: no spawn-helper needed chmod");
}
