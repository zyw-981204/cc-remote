#!/usr/bin/env bun
/**
 * cloud-ws redact 冒烟（spec §7「安全红线」）：
 *
 *   1. 起一个本地 WebSocket "fake bridge worker"，伪装成 CF Worker。
 *   2. 起 daemon，CC_REMOTE_BRIDGE_URL 指向本地 fake bridge。
 *   3. fake bridge 收 daemon 的 hello → 直接发 spawn（cli=claude, cwd=TMP）。
 *      daemon 走 cloud-ws.ts 的 handleIncoming → spawn-ok → openPipe。
 *   4. fake bridge 收 spawn-ok 后发 input：`echo "fake key: <synthetic mock token>"\n`
 *   5. fake bridge 读后续 data 帧，b64 decode 后断言：
 *      - 不包含原始 synthetic mock token
 *      - 包含 redact 形式 `sk-p[REDACTED]9876`（保留首尾 4 字符）
 *   6. kill session、清理 daemon。
 *
 * 用 /bin/bash 充当 claude binary（不需要真 claude），跟 smoke.ts 一致。
 *
 * 任何一步失败 process.exit(1)。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocketServer, WebSocket } from "ws";
import { decodeFrame, encodeFrame, type Frame } from "../shared/src/index.ts";

const ROOT = join(import.meta.dir ?? __dirname, "..");
const DAEMON_ENTRY = join(ROOT, "daemon/src/cli.ts");

const TMP = mkdtempSync(join(tmpdir(), "cc-remote-smoke-redact-"));
const FAKE_HOME = mkdtempSync(join(tmpdir(), "cc-remote-smoke-redact-home-"));
const LOCAL_PORT = 18500 + Math.floor(Math.random() * 500);
const BRIDGE_PORT = 18900 + Math.floor(Math.random() * 100);
const BRIDGE_TOKEN = "smoke-redact-token";

const SECRET = ["sk", "proj", "mocktest0000000000009876"].join("-");
// mask(SECRET): len >= 8, keeps first/last 4 chars -> "sk-p" + "[REDACTED]" + "9876"
const EXPECTED_REDACTED = "sk-p[REDACTED]9876";

function log(...args: unknown[]) {
  // eslint-disable-next-line no-console
  console.log("[smoke-redact]", ...args);
}

async function waitFor<T>(
  pred: () => T | null | undefined,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = pred();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function runSmoke() {
  let daemonChild: ChildProcess | null = null;
  let daemonWs: WebSocket | null = null;
  let bridge: WebSocketServer | null = null;
  let exitErr: Error | null = null;

  const cleanup = async () => {
    if (daemonChild && !daemonChild.killed) {
      daemonChild.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
      if (daemonChild.exitCode === null) daemonChild.kill("SIGKILL");
    }
    try {
      if (daemonWs && daemonWs.readyState === daemonWs.OPEN) daemonWs.terminate();
    } catch {
      // ignore
    }
    if (bridge) {
      for (const client of bridge.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => bridge!.close(() => resolve()));
    }
    try {
      rmSync(TMP, { recursive: true, force: true });
      rmSync(FAKE_HOME, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  try {
    // 1) 起 fake bridge worker
    log("starting fake bridge on", BRIDGE_PORT);
    bridge = new WebSocketServer({ port: BRIDGE_PORT, host: "127.0.0.1" });

    // 接住 daemon 唯一一条连接
    const daemonConn = await new Promise<WebSocket>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("daemon never connected to fake bridge")),
        10_000,
      );
      bridge!.once("connection", (ws) => {
        clearTimeout(timer);
        resolve(ws);
      });

      // 2) 起 daemon
      log("starting daemon, local port", LOCAL_PORT, "cwd allow", TMP);
      const tsxBin = join(ROOT, "daemon/node_modules/.bin/tsx");
      daemonChild = spawn(tsxBin, [DAEMON_ENTRY], {
        cwd: ROOT,
        env: {
          ...process.env,
          HOME: FAKE_HOME,
          CC_REMOTE_DAEMON_NAME: "smoke-redact",
          CC_REMOTE_PORT: String(LOCAL_PORT),
          CC_REMOTE_ALLOWED_DIRS: TMP,
          CC_REMOTE_CLAUDE_BIN: "/bin/bash",
          CC_REMOTE_CODEX_BIN: "/bin/bash",
          CC_REMOTE_BRIDGE_URL: `ws://127.0.0.1:${BRIDGE_PORT}`,
          CC_REMOTE_BRIDGE_TOKEN: BRIDGE_TOKEN,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      daemonChild.stdout!.on("data", (b: Buffer) =>
        process.stdout.write(`[daemon] ${b}`),
      );
      daemonChild.stderr!.on("data", (b: Buffer) =>
        process.stderr.write(`[daemon-err] ${b}`),
      );
      daemonWs = null; // daemonWs is local-ws path, not used in this smoke
    });
    daemonWs = daemonConn;
    log("daemon connected to fake bridge");

    // 3) 协议：等 daemon 的 hello → 不用 hello-ok（cloud-ws 没等），直接驱动
    const incoming: Frame[] = [];
    daemonConn.on("message", (raw) => {
      let f: Frame;
      try {
        f = decodeFrame(raw.toString());
      } catch (e) {
        log("decode err", (e as Error).message);
        return;
      }
      incoming.push(f);
      log("recv", f.t);
    });

    // 等 daemon 发的 hello
    await waitFor(() => incoming.find((f) => f.t === "hello"), 5000, "hello");
    log("got hello from daemon");

    // 4) 发 spawn
    const spawnFrame: Frame = {
      t: "spawn",
      cli: "claude",
      cwd: TMP,
      alias: "redact-smoke",
    };
    daemonConn.send(encodeFrame(spawnFrame));

    const spawnRes = await waitFor(
      () =>
        incoming.find((f) => f.t === "spawn-ok" || f.t === "spawn-fail") as
          | Extract<Frame, { t: "spawn-ok" } | { t: "spawn-fail" }>
          | undefined,
      8000,
      "spawn result",
    );
    if (spawnRes.t !== "spawn-ok") {
      throw new Error(`spawn failed: ${spawnRes.reason}`);
    }
    const sessionId = spawnRes.session.id;
    log("spawned session", sessionId);

    // 5) 发 input：echo "fake key: <SECRET>"
    const cmd = `echo "fake key: ${SECRET}"\n`;
    daemonConn.send(
      encodeFrame({
        t: "input",
        sessionId,
        b64: Buffer.from(cmd, "utf8").toString("base64"),
      }),
    );

    // 6) 等含 "fake key:" 的 data 帧，断言 secret 被脱敏
    const dataFrame = await waitFor(
      () => {
        for (const f of incoming) {
          if (f.t !== "data") continue;
          if (f.sessionId !== sessionId) continue;
          const text = Buffer.from(f.b64, "base64").toString("utf8");
          if (text.includes("fake key:")) return { frame: f, text };
        }
        return undefined;
      },
      6000,
      "data frame with echo",
    );

    log("captured data text:", JSON.stringify(dataFrame.text));

    if (dataFrame.text.includes(SECRET)) {
      throw new Error(
        `REDACT FAILED: data frame still contains raw secret "${SECRET}"`,
      );
    }
    if (!dataFrame.text.includes(EXPECTED_REDACTED)) {
      throw new Error(
        `REDACT FAILED: expected "${EXPECTED_REDACTED}" in data frame, got: ${dataFrame.text}`,
      );
    }
    log("redact OK ✓ (raw secret absent, mask present)");

    // 7) kill session
    daemonConn.send(encodeFrame({ t: "kill", sessionId }));
    await waitFor(
      () =>
        incoming.find(
          (f) => f.t === "exit" && f.sessionId === sessionId,
        ),
      6000,
      "exit",
    );
    log("kill + exit ✓");

    log("ALL SMOKE-REDACT CHECKS PASSED ✅");
  } catch (e) {
    exitErr = e as Error;
    log("FAIL:", (e as Error).message);
  } finally {
    await cleanup();
    process.exit(exitErr ? 1 : 0);
  }
}

void runSmoke();
