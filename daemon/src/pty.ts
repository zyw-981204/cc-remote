/**
 * node-pty wrapper（官方 microsoft/node-pty）。
 *
 * Runtime: Node 22.6+（不是 Bun）。实测 Bun 1.3 event loop 不 poll node-pty 的
 * PTY fd，导致 onData 永远不触发；Node 下 node-pty 工作正常。
 *
 * 安装时如缺 prebuild 会 native build（gyp），前置 xcode-select + python3。
 * v1.1.0 已经有 darwin-arm64 prebuild，但 Bun extract npm tarball 不保留
 * spawn-helper 的 exec bit——postinstall 脚本里 chmod +x 一下。
 */
import * as pty from "node-pty";
import type { ExitReason } from "@cc-remote/shared";

export interface PtyOptions {
  cmd: string;
  args?: string[];
  cwd: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
}

export interface PtyHandle {
  pid: number;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(cb: (data: string) => void): () => void;
  onExit(cb: (code: number, signal: number | undefined) => void): () => void;
  /** Phase E: structured exit reason callback. Fires together with onExit. */
  onExitReason(cb: (reason: ExitReason) => void): () => void;
}

export function spawnPty(opts: PtyOptions): PtyHandle {
  const env: Record<string, string> = {
    ...(Object.fromEntries(
      Object.entries(process.env).filter(([, v]) => typeof v === "string"),
    ) as Record<string, string>),
    ...(opts.env ?? {}),
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    LANG: process.env.LANG ?? "en_US.UTF-8",
  };

  const child = pty.spawn(opts.cmd, opts.args ?? [], {
    name: "xterm-256color",
    cols: opts.cols ?? 100,
    rows: opts.rows ?? 30,
    cwd: opts.cwd,
    env,
  });

  const exitReasonListeners = new Set<(reason: ExitReason) => void>();

  return {
    pid: child.pid,
    write(data) {
      // node-pty 默认 utf8 模式：write() 接受 string；Buffer 入参要按 UTF-8 解码后传
      // 之前用 "binary" 会把多字节 UTF-8 截成 Latin-1 再被 PTY 重编码 → 双重编码烂掉
      if (typeof data === "string") child.write(data);
      else child.write(Buffer.from(data).toString("utf8"));
    },
    resize(cols, rows) {
      try {
        child.resize(cols, rows);
      } catch {
        // child already dead
      }
    },
    kill(signal = "SIGHUP") {
      try {
        child.kill(signal);
      } catch {
        // already dead
      }
    },
    onData(cb) {
      const dispose = child.onData(cb);
      return () => dispose.dispose();
    },
    onExit(cb) {
      const dispose = child.onExit(({ exitCode, signal }) => {
        // Fire structured reason first (cli-exit for fallback pty path)
        const reason: ExitReason = { kind: "cli-exit", code: exitCode };
        for (const l of exitReasonListeners) l(reason);
        cb(exitCode, signal);
      });
      return () => dispose.dispose();
    },
    onExitReason(cb) {
      exitReasonListeners.add(cb);
      return () => exitReasonListeners.delete(cb);
    },
  };
}
