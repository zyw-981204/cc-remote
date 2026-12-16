/**
 * 探测 node-pty 在当前 Bun runtime + macOS arm64 上的状态。
 */
import * as pty from "node-pty";

console.log("process.arch=", process.arch, "process.platform=", process.platform);

try {
  const p = pty.spawn("/bin/bash", ["-c", "echo hi-from-pty"], {
    name: "xterm-256color",
    cols: 80,
    rows: 24,
    cwd: process.env.HOME ?? "/tmp",
    env: process.env as Record<string, string>,
  });
  p.onData((d) => process.stdout.write(`[pty data] ${d}`));
  p.onExit(({ exitCode, signal }) => {
    console.log(`\n[pty exit] code=${exitCode} signal=${signal}`);
    process.exit(0);
  });
  setTimeout(() => {
    console.error("timeout, killing");
    p.kill();
    process.exit(2);
  }, 3000);
} catch (e) {
  console.error("[pty error]", e);
  process.exit(1);
}
