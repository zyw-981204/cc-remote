#!/usr/bin/env node
/**
 * cc-remote 命令行工具。
 *
 * Subcommands:
 *   cc-remote approve [--qr|--copy|--psk] [--pages-url <url>]
 *                                            默认调 Worker /bridge/issue-code
 *                                            拿一次性短码（5min）；--psk 兜底打印原始 PSK
 *   cc-remote status              检查 daemon 是否在跑
 *   cc-remote start [--foreground] 启动 daemon (默认后台+日志；--foreground 前台用于 launchd)
 *   cc-remote stop                停止 daemon
 *   cc-remote logs [-f]           看 daemon 日志
 *   cc-remote secrets             打印所有 secret
 *   cc-remote info                打印 worker / pages / 端口等关键信息
 *   cc-remote launchd <sub>       macOS 自启动：install/uninstall/status/logs
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, openSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn, execSync } from "node:child_process";

const HOME = homedir();
const CONFIG_DIR = join(HOME, ".cc-remote");
const SECRETS_FILE = join(CONFIG_DIR, "secrets.env");
const LOG_FILE = join(CONFIG_DIR, "daemon.log");
const PID_FILE = join(CONFIG_DIR, "daemon.pid");

// daemon 源码位置：以 cli-tool.ts 自己所在路径推断
const CLI_TOOL_DIR = new URL(".", import.meta.url).pathname;
const DAEMON_ENTRY = join(CLI_TOOL_DIR, "cli.ts"); // daemon main entry

function readSecrets(): Record<string, string> {
  if (!existsSync(SECRETS_FILE)) return {};
  const text = readFileSync(SECRETS_FILE, "utf-8");
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^([A-Z_]+)="?(.*?)"?$/);
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

function getPid(): number | null {
  if (!existsSync(PID_FILE)) return null;
  const pid = parseInt(readFileSync(PID_FILE, "utf-8").trim(), 10);
  if (!pid) return null;
  try {
    process.kill(pid, 0); // signal 0 = check alive
    return pid;
  } catch {
    return null;
  }
}

async function cmdApprove(args: string[]) {
  const secrets = readSecrets();
  const pagesUrlIdx = args.indexOf("--pages-url");
  const pagesUrlFromFlag =
    pagesUrlIdx >= 0 && args[pagesUrlIdx + 1] && !args[pagesUrlIdx + 1]!.startsWith("-")
      ? args[pagesUrlIdx + 1]!
      : "";
  const rawPagesUrl = (
    pagesUrlFromFlag ||
    process.env.PAGES_URL ||
    secrets["PAGES_URL"] ||
    ""
  ).trim();
  if (!rawPagesUrl) {
    console.error("error: PAGES_URL is required.");
    console.error("  Option 1: set PAGES_URL=\"https://<your-pages-project>.pages.dev\" in", SECRETS_FILE);
    console.error("  Option 2: export PAGES_URL=\"https://<your-pages-project>.pages.dev\"");
    console.error("  Option 3: pass --pages-url https://<your-pages-project>.pages.dev");
    process.exit(1);
  }
  const pagesUrl = rawPagesUrl.replace(/\/+$/, "");

  const wantQr = args.includes("--qr");
  const wantCopy = args.includes("--copy");
  const wantPsk = args.includes("--psk");

  // 兜底分支：直接打印原始 PSK（用于首次部署 / 全部 token 都失效 / Worker 挂了等紧急 bootstrap）
  if (wantPsk) {
    return cmdApprovePskFallback(args, secrets, pagesUrl);
  }

  // 默认：调 Worker /bridge/issue-code 拿一次性短码
  const workerUrl = secrets["WORKER_URL"];
  const bridgeToken = secrets["BRIDGE_TOKEN"];
  if (!workerUrl || !bridgeToken) {
    console.error("WORKER_URL or BRIDGE_TOKEN missing in", SECRETS_FILE);
    console.error("Fallback: try `cc-remote approve --psk` to bootstrap with raw PSK");
    process.exit(1);
  }

  let code: string;
  let ttl: number;
  try {
    const resp = await fetch(`${workerUrl.replace(/\/$/, "")}/bridge/issue-code`, {
      method: "POST",
      headers: { "X-Bridge-Token": bridgeToken },
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`worker ${resp.status} ${txt}`);
    }
    const json = (await resp.json()) as { code: string; ttl: number };
    code = json.code;
    ttl = json.ttl;
  } catch (e) {
    console.error("issue-code failed:", (e as Error).message);
    console.error("");
    console.error("Fallback: `cc-remote approve --psk` 直接打印 PSK（bootstrap 紧急通道）");
    process.exit(1);
  }

  const fullUrl = `${pagesUrl}/approve?code=${encodeURIComponent(code)}`;

  if (wantQr) {
    printQrCode(fullUrl);
    console.log("");
    console.log(`一次性短码: ${code}  (${ttl}s 内有效)`);
    console.log(`→ 手机扫码：自动打开 ${pagesUrl}/approve 且 code 已填好，点"绑定"即可`);
    console.log("");
    console.log("URL (兜底手敲):", fullUrl);
    return;
  }

  if (wantCopy) {
    try {
      execSync("pbcopy", { input: code });
      console.log(`一次性短码已复制到剪贴板: ${code}  (${ttl}s 内有效)`);
    } catch (e) {
      console.log(code);
      console.error("(pbcopy failed:", (e as Error).message, "- printed instead)");
    }
  } else {
    console.log(code);
  }
  console.log("");
  console.log(`→ ${ttl}s 内粘到 Code 输入框：${pagesUrl}/approve`);
  console.log(`  或直接打开 URL：${fullUrl}`);
  console.log("");
  console.log("Tip: 跨设备绑定试试 `cc-remote approve --qr`，手机扫码即可");
  console.log("Tip: bootstrap 紧急通道 `cc-remote approve --psk` 打印原始 PSK");
}

/**
 * 兜底：直接打印原始 PSK。保留这条路径给首次部署 / Worker 挂了 / PSK 还没人用过的场景。
 */
function cmdApprovePskFallback(
  args: string[],
  secrets: Record<string, string>,
  pagesUrl: string,
) {
  const psk = secrets["APPROVE_PSK"];
  if (!psk) {
    console.error("APPROVE_PSK not found in", SECRETS_FILE);
    console.error("Run `cc-remote init` first (or check ~/.cc-remote/secrets.env)");
    process.exit(1);
  }
  const fullUrl = `${pagesUrl}/approve?code=${encodeURIComponent(psk)}`;

  const wantQr = args.includes("--qr");
  const wantCopy = args.includes("--copy");

  if (wantQr) {
    printQrCode(fullUrl);
    console.log("");
    console.log(`→ 手机扫码：自动打开 ${pagesUrl}/approve 且 code 已填好，点"绑定"即可`);
    console.log("");
    console.log("URL (兜底手敲):", fullUrl);
    return;
  }

  if (wantCopy) {
    try {
      execSync("pbcopy", { input: psk });
      console.log("APPROVE_PSK copied to clipboard");
    } catch (e) {
      console.log(psk);
      console.error("(pbcopy failed:", (e as Error).message, "- printed instead)");
    }
  } else {
    console.log(psk);
  }
  console.log("");
  console.log("→ (bootstrap PSK) Paste this into the Code field at:");
  console.log(`  ${pagesUrl}/approve`);
  console.log("");
  console.log("注意：PSK 一次性，用完想再绑要 `wrangler secret put APPROVE_PSK`");
  console.log("日常多设备绑定请用 `cc-remote approve`（不带 --psk）拿短码");
}

function printQrCode(text: string): void {
  // 优先用 qrencode（brew install qrencode 一行装好）
  try {
    const out = execSync(`qrencode -t UTF8 -m 1 ${JSON.stringify(text)}`, {
      encoding: "utf-8",
    });
    process.stdout.write(out);
    return;
  } catch {
    // ignore, try fallback
  }
  // fallback：用 Google Charts API 生成（需联网，但 macOS 自带浏览器能打开）
  const fallbackUrl = `https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=${encodeURIComponent(text)}`;
  console.log("(qrencode 未安装：`brew install qrencode` 后再跑可直接终端显示)");
  console.log("先用以下 URL 在浏览器打开看 QR：");
  console.log(`  ${fallbackUrl}`);
}

function cmdStatus() {
  const pid = getPid();
  let portPid: string | null = null;
  try {
    const out = execSync("lsof -iTCP:7777 -sTCP:LISTEN -P -t 2>/dev/null || true")
      .toString()
      .trim();
    if (out) portPid = out.split("\n")[0]!;
  } catch {
    // ignore
  }

  if (pid) {
    let logMtime = "(no log)";
    try {
      logMtime = statSync(LOG_FILE).mtime.toISOString();
    } catch {
      // ignore
    }
    console.log(`daemon running via cc-remote (pid ${pid}), log mtime: ${logMtime}`);
  } else if (portPid) {
    console.log(`daemon running externally on :7777 (pid ${portPid})`);
    console.log("(not via 'cc-remote start' — start/stop subcommands won't manage it)");
  } else {
    console.log("daemon not running");
  }
}

const DAEMON_NAME_RE = /^[a-z0-9-]{1,32}$/;

function cmdStart(args: string[] = []) {
  const foreground = args.includes("--foreground") || args.includes("-F");

  if (!foreground && getPid()) {
    console.log("daemon already running, use `cc-remote stop` first");
    process.exit(1);
  }
  mkdirSync(CONFIG_DIR, { recursive: true });
  const secrets = readSecrets();

  // Phase 3: 解析 --name <n>；优先级：CLI flag > secrets.env DAEMON_NAME
  const nameIdx = args.indexOf("--name");
  const nameFromCli = nameIdx >= 0 && args[nameIdx + 1] && !args[nameIdx + 1]!.startsWith("-") ? args[nameIdx + 1]! : null;
  const nameFromSecrets = secrets["DAEMON_NAME"] ?? null;
  const daemonName = nameFromCli ?? nameFromSecrets;

  if (!daemonName) {
    console.error(
      "error: daemon name is required.\n" +
      "  Option 1: cc-remote start --name <n>\n" +
      "  Option 2: add DAEMON_NAME=<n> to ~/.cc-remote/secrets.env\n" +
      "  Name must match ^[a-z0-9-]{1,32}$",
    );
    process.exit(1);
  }
  if (!DAEMON_NAME_RE.test(daemonName)) {
    console.error(
      `error: invalid daemon name: '${daemonName}'\n` +
      "  Name must match ^[a-z0-9-]{1,32}$ (lowercase letters, digits, hyphens, 1-32 chars)",
    );
    process.exit(1);
  }

  const env: Record<string, string> = {
    ...(Object.fromEntries(
      Object.entries(process.env).filter(([, v]) => typeof v === "string"),
    ) as Record<string, string>),
  };
  // 把 secrets 注入环境（如果配了）
  if (secrets["WORKER_URL"]) env["CC_REMOTE_BRIDGE_URL"] = secrets["WORKER_URL"];
  if (secrets["BRIDGE_TOKEN"]) env["CC_REMOTE_BRIDGE_TOKEN"] = secrets["BRIDGE_TOKEN"];
  // Phase 3: 注入 daemon name
  env["CC_REMOTE_DAEMON_NAME"] = daemonName;

  // 找 tsx
  const tsxBin = findTsx();
  if (!tsxBin) {
    console.error("tsx not found. Did you run `bun install` in cc-remote/?");
    process.exit(1);
  }

  if (foreground) {
    // launchd / 容器场景：不 fork、不写 PID、stdio 透传给父进程
    // launchd 拿 stdout/stderr 重定向到 StandardOutPath / StandardErrorPath
    const child = spawn(tsxBin, [DAEMON_ENTRY], {
      env,
      stdio: "inherit",
    });
    const forward = (sig: NodeJS.Signals) => {
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    };
    process.on("SIGTERM", () => forward("SIGTERM"));
    process.on("SIGINT", () => forward("SIGINT"));
    process.on("SIGHUP", () => forward("SIGHUP"));
    child.on("exit", (code, signal) => {
      // daemon 退出 = 我们也退出，让 launchd 自己决定是否 KeepAlive 重拉
      if (signal) {
        // 模拟被信号杀死时的退出码（128 + signal number 的近似），
        // 至少非 0，触发 launchd KeepAlive.SuccessfulExit=false
        process.exit(1);
      }
      process.exit(code ?? 0);
    });
    return;
  }

  const child = spawn(tsxBin, [DAEMON_ENTRY], {
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logFd = openSync(LOG_FILE, "a");
  child.stdout?.on("data", (b) => writeSync(logFd, b));
  child.stderr?.on("data", (b) => writeSync(logFd, b));
  child.unref();
  writeFileSync(PID_FILE, String(child.pid));
  console.log(`daemon started (pid ${child.pid}), logs → ${LOG_FILE}`);
}

function cmdStop() {
  const pid = getPid();
  if (!pid) {
    console.log("daemon not running");
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
    console.log(`sent SIGTERM to ${pid}, waiting 3s...`);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch {
        console.log("daemon stopped");
        return;
      }
      execSync("sleep 0.1");
    }
    process.kill(pid, "SIGKILL");
    console.log(`SIGKILL sent to ${pid}`);
  } catch (e) {
    console.error("stop failed:", (e as Error).message);
  }
}

function cmdLogs(args: string[]) {
  if (!existsSync(LOG_FILE)) {
    console.log("no log file yet:", LOG_FILE);
    return;
  }
  if (args.includes("-f") || args.includes("--follow")) {
    spawn("tail", ["-f", LOG_FILE], { stdio: "inherit" });
    return;
  }
  spawn("tail", ["-n", "50", LOG_FILE], { stdio: "inherit" });
}

function cmdSecrets() {
  const s = readSecrets();
  if (Object.keys(s).length === 0) {
    console.log("no secrets at", SECRETS_FILE);
    return;
  }
  for (const [k, v] of Object.entries(s)) {
    console.log(`${k}=${v}`);
  }
}

function cmdInfo() {
  const secrets = readSecrets();
  console.log("config dir:", CONFIG_DIR);
  console.log("daemon log:", LOG_FILE);
  console.log("daemon entry:", DAEMON_ENTRY);
  console.log("");
  const pid = getPid();
  let portPid: string | null = null;
  try {
    const out = execSync("lsof -iTCP:7777 -sTCP:LISTEN -P -t 2>/dev/null || true")
      .toString()
      .trim();
    if (out) portPid = out.split("\n")[0]!;
  } catch {
    // ignore
  }
  if (pid) console.log("daemon:", `running via cc-remote (pid ${pid})`);
  else if (portPid) console.log("daemon:", `running externally (pid ${portPid})`);
  else console.log("daemon: stopped");

  console.log("Worker URL:", secrets["WORKER_URL"] || "(unset)");
  console.log("Pages URL:", secrets["PAGES_URL"] || process.env.PAGES_URL || "(unset)");
}

const LAUNCHD_LABEL = "com.cc-remote.daemon";

function repoRoot(): string {
  // cli-tool.ts 位于 <repo>/daemon/src/ → 回退两级
  return join(CLI_TOOL_DIR, "..", "..");
}

function cmdLaunchd(args: string[]) {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "install":
    case "uninstall": {
      const script = join(
        repoRoot(),
        "scripts",
        sub === "install" ? "install-launchd.sh" : "uninstall-launchd.sh",
      );
      if (!existsSync(script)) {
        console.error("script not found:", script);
        console.error(
          "(cc-remote 必须从已安装依赖的 cc-remote 仓库里跑；如果是 symlink，符号链接的目标必须是仓库内的 daemon/bin/cc-remote)",
        );
        process.exit(1);
      }
      const child = spawn("bash", [script, ...rest], { stdio: "inherit" });
      child.on("exit", (code) => process.exit(code ?? 0));
      return;
    }
    case "status": {
      const uid = process.getuid?.() ?? 0;
      const target = `gui/${uid}/${LAUNCHD_LABEL}`;
      const child = spawn("launchctl", ["print", target], { stdio: "inherit" });
      child.on("exit", (code) => {
        if (code !== 0) {
          console.error("");
          console.error(`(launchctl print ${target} failed — 服务可能未安装)`);
          console.error("  安装: ./scripts/install-launchd.sh");
        }
        process.exit(code ?? 0);
      });
      return;
    }
    case "logs": {
      const follow = rest.includes("-f") || rest.includes("--follow");
      const stdoutLog = join(CONFIG_DIR, "launchd.stdout.log");
      const stderrLog = join(CONFIG_DIR, "launchd.stderr.log");
      const targets: string[] = [];
      if (existsSync(stderrLog)) targets.push(stderrLog);
      if (existsSync(stdoutLog)) targets.push(stdoutLog);
      if (targets.length === 0) {
        console.log("no launchd logs yet at", stderrLog, "or", stdoutLog);
        console.log("(daemon 还没被 launchd 启动过，或者日志路径变了)");
        return;
      }
      const tailArgs = follow ? ["-F", ...targets] : ["-n", "50", ...targets];
      spawn("tail", tailArgs, { stdio: "inherit" });
      return;
    }
    case "refresh": {
      // rsync source → runtime（差量），然后 kickstart launchd daemon
      const plistPath = join(HOME, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
      if (!existsSync(plistPath)) {
        console.error(`LaunchAgent 尚未安装，先跑 cc-remote launchd install`);
        console.error(`  (expected: ${plistPath})`);
        process.exit(1);
      }
      const syncScript = join(repoRoot(), "scripts", "sync-runtime.sh");
      if (!existsSync(syncScript)) {
        console.error("script not found:", syncScript);
        process.exit(1);
      }
      const syncChild = spawn("bash", [syncScript], { stdio: "inherit" });
      syncChild.on("exit", (syncCode) => {
        if (syncCode !== 0) {
          console.error("sync-runtime.sh 失败，退出码:", syncCode);
          process.exit(syncCode ?? 1);
        }
        const uid = process.getuid?.() ?? 0;
        console.log("重启 launchd daemon...");
        const kickChild = spawn(
          "launchctl",
          ["kickstart", "-k", `gui/${uid}/${LAUNCHD_LABEL}`],
          { stdio: "inherit" },
        );
        kickChild.on("exit", (kickCode) => {
          if (kickCode !== 0) {
            console.error("launchctl kickstart 失败，退出码:", kickCode);
            process.exit(kickCode ?? 1);
          }
          console.log("launchd daemon 已用最新 runtime 重启。");
          process.exit(0);
        });
      });
      return;
    }
    case undefined:
    case "help":
    case "-h":
    case "--help":
      console.log(`cc-remote launchd <subcommand>

  install        装 launchd LaunchAgent（开机自启 + KeepAlive）
  uninstall      卸载 LaunchAgent
  status         显示 launchctl print 输出
  logs [-f]      看 ~/.cc-remote/launchd.{stdout,stderr}.log
  refresh        rsync 源码 → runtime 镜像（差量），然后 kickstart daemon

底层脚本: scripts/install-launchd.sh / scripts/uninstall-launchd.sh / scripts/sync-runtime.sh
`);
      return;
    default:
      console.error("unknown launchd subcommand:", sub);
      console.error("usage: cc-remote launchd <install|uninstall|status|logs|refresh>");
      process.exit(2);
  }
}

// ---- tmux adopt / tmux-ls / tmux-kill 入口（CLI-only，连本地 daemon WS）----

const DEFAULT_PORT = 7777;

/** 给本地 daemon 发一个 frame，等待匹配的响应或 ws 关掉。 */
async function callLocalWs(
  request: unknown,
  matchResp: (f: { t: string } & Record<string, unknown>) => boolean,
  timeoutMs = 5000,
): Promise<{ t: string } & Record<string, unknown>> {
  // 用 dynamic import 避免在不需要时 load ws 包（ws 已经是 daemon 的依赖）
  const wsMod = await import("ws");
  const WS = wsMod.WebSocket;
  const port = Number(process.env.CC_REMOTE_PORT ?? DEFAULT_PORT);
  const ws = new WS(`ws://127.0.0.1:${port}`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`timeout waiting for daemon response on :${port}`));
    }, timeoutMs);
    ws.once("error", (e: Error) => {
      clearTimeout(timer);
      reject(new Error(`ws connect failed (is daemon running on :${port}?): ${e.message}`));
    });
    ws.once("open", () => {
      ws.send(JSON.stringify(request));
    });
    ws.on("message", (raw: Buffer) => {
      let frame: { t: string } & Record<string, unknown>;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (matchResp(frame)) {
        clearTimeout(timer);
        try { ws.close(); } catch { /* ignore */ }
        resolve(frame);
      }
    });
  });
}

interface TmuxCandidate {
  name: string;
  cwd: string;
  panePid: number;
  managed: boolean;
}

async function cmdTmuxLs() {
  let frame: { t: string } & Record<string, unknown>;
  try {
    frame = await callLocalWs(
      { t: "list-tmux" },
      (f) => f.t === "list-tmux-result",
      5000,
    );
  } catch (e) {
    console.error("tmux-ls failed:", (e as Error).message);
    process.exit(1);
  }
  const sessions = (frame.sessions as TmuxCandidate[]) ?? [];
  if (sessions.length === 0) {
    console.log("(no tmux sessions; tmux server may not be running)");
    return;
  }
  // 表格输出：name | cwd | pid | managed
  const rows = sessions.map((s) => ({
    name: s.name,
    cwd: s.cwd || "-",
    pid: String(s.panePid),
    managed: s.managed ? "yes" : "no",
  }));
  const widths = {
    name: Math.max(4, ...rows.map((r) => r.name.length)),
    cwd: Math.max(3, ...rows.map((r) => r.cwd.length)),
    pid: Math.max(3, ...rows.map((r) => r.pid.length)),
    managed: 7,
  };
  const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - s.length));
  console.log(
    `${pad("NAME", widths.name)}  ${pad("CWD", widths.cwd)}  ${pad("PID", widths.pid)}  ${pad("MANAGED", widths.managed)}`,
  );
  for (const r of rows) {
    console.log(
      `${pad(r.name, widths.name)}  ${pad(r.cwd, widths.cwd)}  ${pad(r.pid, widths.pid)}  ${pad(r.managed, widths.managed)}`,
    );
  }
  const adoptable = sessions.filter((s) => !s.managed);
  if (adoptable.length > 0) {
    console.log("");
    console.log(`adopt 候选：${adoptable.map((s) => s.name).join(", ")}`);
    console.log("用法: cc-remote adopt <name> [--cli claude|codex] [--alias X]");
  }
}

async function cmdAdopt(args: string[]) {
  const positional = args.filter((a) => !a.startsWith("--"));
  const name = positional[0];
  if (!name) {
    console.error("usage: cc-remote adopt <tmux-name> [--cli claude|codex] [--alias X]");
    process.exit(2);
  }
  let cli: "claude" | "codex" = "claude";
  const cliIdx = args.indexOf("--cli");
  if (cliIdx >= 0 && args[cliIdx + 1]) {
    const v = args[cliIdx + 1];
    if (v !== "claude" && v !== "codex") {
      console.error("--cli must be 'claude' or 'codex'");
      process.exit(2);
    }
    cli = v;
  }
  let alias: string | undefined;
  const aliasIdx = args.indexOf("--alias");
  if (aliasIdx >= 0 && args[aliasIdx + 1]) {
    alias = args[aliasIdx + 1];
  }

  const req: Record<string, unknown> = { t: "adopt", tmuxName: name, cli };
  if (alias) req.alias = alias;

  let frame: { t: string } & Record<string, unknown>;
  try {
    frame = await callLocalWs(
      req,
      (f) => f.t === "adopt-ok" || f.t === "adopt-fail",
      8000,
    );
  } catch (e) {
    console.error("adopt failed:", (e as Error).message);
    process.exit(1);
  }
  if (frame.t === "adopt-ok") {
    const s = frame.session as { id: string; alias: string; cli: string; cwd: string };
    console.log(`adopted ✓`);
    console.log(`  session id: ${s.id}`);
    console.log(`  alias:      ${s.alias}`);
    console.log(`  cli:        ${s.cli}`);
    console.log(`  cwd:        ${s.cwd}`);
    console.log(`  tmux name:  ${name}`);
    console.log("");
    console.log("→ 现在在网页 session 列表里能看到了；kill 默认只 unadopt（保留 tmux session）");
  } else {
    console.error("adopt failed:", frame.reason);
    process.exit(1);
  }
}

// ---- history list / resume（debug 入口，前端是另一条路径） ----

interface HistoryEntryLike {
  id: string;
  cli: "claude" | "codex";
  cwd: string | null;
  title: string;
  lastModified: number;
  resumable: "ok" | "needsAllowedDir" | "cwdMissing" | "unknownCwd";
  filePath: string;
}

async function cmdHistoryList(args: string[]) {
  let cli: "claude" | "codex" | "all" = "all";
  const cliIdx = args.indexOf("--cli");
  if (cliIdx >= 0 && args[cliIdx + 1]) {
    const v = args[cliIdx + 1];
    if (v !== "claude" && v !== "codex" && v !== "all") {
      console.error("--cli must be claude|codex|all");
      process.exit(2);
    }
    cli = v;
  }
  let limit = 50;
  const limIdx = args.indexOf("--limit");
  if (limIdx >= 0 && args[limIdx + 1]) {
    const n = Number(args[limIdx + 1]);
    if (Number.isFinite(n) && n > 0) limit = n;
  }
  let frame: { t: string } & Record<string, unknown>;
  try {
    frame = await callLocalWs(
      { t: "list-history", cli, limit },
      (f) => f.t === "list-history-result",
      10_000,
    );
  } catch (e) {
    console.error("history list failed:", (e as Error).message);
    process.exit(1);
  }
  const entries = (frame.entries as HistoryEntryLike[]) ?? [];
  if (entries.length === 0) {
    console.log("(no history entries)");
    return;
  }
  // 简单表格：ID(短) | CLI | RESUMABLE | MTIME | TITLE | CWD
  const rows = entries.map((e) => ({
    id: e.id.slice(0, 8),
    cli: e.cli,
    resumable: e.resumable,
    mtime: new Date(e.lastModified).toISOString().slice(0, 16).replace("T", " "),
    title: (e.title || "").slice(0, 40),
    cwd: e.cwd ?? "(unknown)",
  }));
  const widths = {
    id: Math.max(2, ...rows.map((r) => r.id.length)),
    cli: Math.max(3, ...rows.map((r) => r.cli.length)),
    resumable: Math.max(9, ...rows.map((r) => r.resumable.length)),
    mtime: 16,
    title: Math.max(5, ...rows.map((r) => r.title.length)),
    cwd: Math.max(3, ...rows.map((r) => r.cwd.length)),
  };
  const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - s.length));
  console.log(
    `${pad("ID", widths.id)}  ${pad("CLI", widths.cli)}  ${pad("RESUMABLE", widths.resumable)}  ${pad("MTIME", widths.mtime)}  ${pad("TITLE", widths.title)}  ${pad("CWD", widths.cwd)}`,
  );
  for (const r of rows) {
    console.log(
      `${pad(r.id, widths.id)}  ${pad(r.cli, widths.cli)}  ${pad(r.resumable, widths.resumable)}  ${pad(r.mtime, widths.mtime)}  ${pad(r.title, widths.title)}  ${pad(r.cwd, widths.cwd)}`,
    );
  }
  console.log("");
  console.log(
    `total ${entries.length}${(frame.hasMore as boolean) ? " (more available, use --limit to expand)" : ""}`,
  );
  console.log(
    "resume:  cc-remote history resume <id> --cli claude|codex [--mode fork|in-place]",
  );
  console.log("(--id 可以是任意非空前缀，daemon 端按完整 id 解析，CLI 自动补全)");
}

async function cmdHistoryResume(args: string[]) {
  const positional = args.filter((a) => !a.startsWith("--"));
  const idPrefix = positional[0];
  if (!idPrefix) {
    console.error(
      "usage: cc-remote history resume <id|id-prefix> --cli claude|codex [--mode fork|in-place]",
    );
    process.exit(2);
  }
  let cli: "claude" | "codex" | null = null;
  const cliIdx = args.indexOf("--cli");
  if (cliIdx >= 0 && args[cliIdx + 1]) {
    const v = args[cliIdx + 1];
    if (v !== "claude" && v !== "codex") {
      console.error("--cli must be claude|codex");
      process.exit(2);
    }
    cli = v;
  }
  if (!cli) {
    console.error("--cli is required (claude|codex)");
    process.exit(2);
  }
  let mode: "fork" | "in-place" = "fork";
  const modeIdx = args.indexOf("--mode");
  if (modeIdx >= 0 && args[modeIdx + 1]) {
    const v = args[modeIdx + 1];
    if (v !== "fork" && v !== "in-place") {
      console.error("--mode must be fork|in-place");
      process.exit(2);
    }
    mode = v;
  }

  // 先 list 一下，按 idPrefix 找完整 id（方便用户只敲前 8 位）
  let listFrame: { t: string } & Record<string, unknown>;
  try {
    listFrame = await callLocalWs(
      { t: "list-history", cli, limit: 500 },
      (f) => f.t === "list-history-result",
      10_000,
    );
  } catch (e) {
    console.error("history list failed:", (e as Error).message);
    process.exit(1);
  }
  const entries = (listFrame.entries as HistoryEntryLike[]) ?? [];
  const matches = entries.filter((e) => e.id.startsWith(idPrefix));
  if (matches.length === 0) {
    console.error(`no history entry matches id prefix '${idPrefix}' under cli=${cli}`);
    process.exit(1);
  }
  if (matches.length > 1) {
    console.error(`id prefix '${idPrefix}' is ambiguous (${matches.length} matches):`);
    for (const m of matches.slice(0, 10)) {
      console.error(`  ${m.id}  ${m.title.slice(0, 60)}`);
    }
    process.exit(1);
  }
  const entry = matches[0]!;
  if (entry.resumable !== "ok") {
    console.error(`entry not resumable: status=${entry.resumable}`);
    if (entry.resumable === "needsAllowedDir") {
      console.error(
        `  cwd: ${entry.cwd} — add to CC_REMOTE_ALLOWED_DIRS to enable resume`,
      );
    }
    process.exit(1);
  }

  let frame: { t: string } & Record<string, unknown>;
  try {
    frame = await callLocalWs(
      { t: "resume-history", cli, id: entry.id, mode },
      (f) => f.t === "resume-history-ok" || f.t === "resume-history-fail",
      10_000,
    );
  } catch (e) {
    console.error("resume failed:", (e as Error).message);
    process.exit(1);
  }
  if (frame.t === "resume-history-ok") {
    const s = frame.session as {
      id: string;
      alias: string;
      cli: string;
      cwd: string;
    };
    console.log("resumed ✓");
    console.log(`  session id: ${s.id}`);
    console.log(`  alias:      ${s.alias}`);
    console.log(`  cli:        ${s.cli}`);
    console.log(`  cwd:        ${s.cwd}`);
    console.log(`  mode:       ${mode}`);
    console.log(`  from:       ${entry.cli}/${entry.id}`);
  } else {
    console.error("resume failed:", frame.reason);
    process.exit(1);
  }
}

async function cmdHistory(args: string[]) {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      await cmdHistoryList(rest);
      return;
    case "resume":
      await cmdHistoryResume(rest);
      return;
    case undefined:
    case "help":
    case "-h":
    case "--help":
      console.log(`cc-remote history <subcommand>

  list   [--cli claude|codex|all] [--limit N]
         列本机历史 jsonl 会话（按 mtime 倒序，默认 limit=50）
  resume <id|id-prefix> --cli claude|codex [--mode fork|in-place]
         从历史 jsonl 起一个新 tmux session 继续聊（默认 mode=fork）

Notes:
  - fork:    Claude --fork-session / Codex 'codex fork'；不写原 jsonl
  - in-place:Claude --resume / Codex 'codex resume'；继续写原 jsonl（race 风险，自负）
`);
      return;
    default:
      console.error("unknown history subcommand:", sub);
      console.error("usage: cc-remote history <list|resume>");
      process.exit(2);
  }
}

async function cmdTmuxKill(args: string[]) {
  const id = args[0];
  if (!id) {
    console.error("usage: cc-remote tmux-kill <session-id>");
    console.error("(对 adopted session 也真杀 tmux session；普通 spawn session 同样真杀)");
    process.exit(2);
  }
  // force-kill 是单向通知；daemon 不回特定确认帧。
  // 简单做法：发完关连接即可。可以选择 best-effort 等 100ms 让 daemon 处理。
  const wsMod = await import("ws");
  const WS = wsMod.WebSocket;
  const port = Number(process.env.CC_REMOTE_PORT ?? DEFAULT_PORT);
  const ws = new WS(`ws://127.0.0.1:${port}`);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`timeout connecting daemon on :${port}`));
    }, 3000);
    ws.once("error", (e: Error) => {
      clearTimeout(timer);
      reject(new Error(`ws connect failed (is daemon running on :${port}?): ${e.message}`));
    });
    ws.once("open", () => {
      clearTimeout(timer);
      ws.send(JSON.stringify({ t: "force-kill", sessionId: id }));
      // 等 100ms 让 daemon 处理完再关
      setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        resolve();
      }, 150);
    });
  }).catch((e: Error) => {
    console.error("tmux-kill failed:", e.message);
    process.exit(1);
  });
  console.log(`force-kill sent for session ${id}`);
  console.log("(tmux session 应被杀掉；如果对应的是 adopted session，外部 tmux name 也一并消失)");
}

function findTsx(): string | null {
  // try a few locations relative to daemon dir
  const candidates = [
    join(CLI_TOOL_DIR, "..", "node_modules", ".bin", "tsx"),
    join(CLI_TOOL_DIR, "..", "..", "daemon", "node_modules", ".bin", "tsx"),
    join(CLI_TOOL_DIR, "..", "..", "node_modules", ".bin", "tsx"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  try {
    const which = execSync("which tsx 2>/dev/null || true").toString().trim();
    if (which) return which;
  } catch {
    // ignore
  }
  return null;
}

function usage() {
  console.log(`cc-remote — Remote Claude/Codex CLI control

Commands:
  approve [--qr|--copy|--psk] [--pages-url <url>]
                       默认：调 Worker 拿一次性短码（5min），用于绑定新设备
                       --qr         出二维码（URL 直接带 code）
                       --copy       短码复制到剪贴板
                       --psk        兜底：直接打印原始 PSK（首次部署/Worker 挂了/紧急 bootstrap）
                       --pages-url  覆盖 PAGES_URL（也可通过环境变量或 secrets.env 设置）
  status               Check if daemon is running
  start --name <n> [--foreground]
                       Start daemon in background (default) 或 前台（launchd 用）
                       --name <n>   必填：daemon 标识（^[a-z0-9-]{1,32}$）
                                    可在 ~/.cc-remote/secrets.env 里设 DAEMON_NAME=<n> 省略该参数
  stop                 Stop daemon
  logs [-f]            Show daemon logs (-f to follow)
  secrets              List all stored secrets
  info                 Show config paths + daemon state
  launchd <sub>        macOS 自启动管理：install / uninstall / status / logs [-f] / refresh
  tmux-ls              列所有 tmux session（adopt 候选）
  adopt <tmux-name>    接管外部 tmux session
                       [--cli claude|codex] [--alias X]
  tmux-kill <id>       强制真杀对应 tmux session（adopted 也杀）
  history <sub>        历史 jsonl 会话：list / resume（debug 入口）

Examples:
  cc-remote approve            # 拿一次性短码
  cc-remote approve --qr       # 手机扫码绑定
  cc-remote approve --psk      # 紧急 bootstrap
  cc-remote start && cc-remote logs -f
  cc-remote history list --cli claude --limit 20
  cc-remote history resume <id-prefix> --cli claude --mode fork
`);
}

const [, , subcmd, ...rest] = process.argv;
async function main() {
  switch (subcmd) {
    case "approve":
      await cmdApprove(rest);
      break;
    case "status":
      cmdStatus();
      break;
    case "start":
      cmdStart(rest);
      break;
    case "launchd":
      cmdLaunchd(rest);
      break;
    case "tmux-ls":
      await cmdTmuxLs();
      break;
    case "adopt":
      await cmdAdopt(rest);
      break;
    case "tmux-kill":
      await cmdTmuxKill(rest);
      break;
    case "history":
      await cmdHistory(rest);
      break;
    case "stop":
      cmdStop();
      break;
    case "logs":
      cmdLogs(rest);
      break;
    case "secrets":
      cmdSecrets();
      break;
    case "info":
      cmdInfo();
      break;
    case "help":
    case "--help":
    case "-h":
    case undefined:
      usage();
      break;
    default:
      console.error("unknown command:", subcmd);
      usage();
      process.exit(2);
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
