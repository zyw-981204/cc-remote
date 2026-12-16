import * as pty from "node-pty";

console.log("arch=", process.arch, "platform=", process.platform);

const p = pty.spawn("/bin/bash", ["-c", "echo HELLO; exit 0"], {
  name: "xterm-256color",
  cols: 80,
  rows: 24,
  cwd: process.env.HOME ?? "/tmp",
  env: process.env as Record<string, string>,
});

console.log("spawned pid=", p.pid);

let received = "";
p.onData((d) => {
  received += d;
  console.log("[data]", JSON.stringify(d));
});

p.onExit((e) => {
  console.log("[exit]", e);
  console.log("[received total]:", JSON.stringify(received));
  process.exit(0);
});

setTimeout(() => {
  console.error("TIMEOUT, received so far:", JSON.stringify(received));
  process.exit(2);
}, 2000);
