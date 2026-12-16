/**
 * daemon 配置：读 ~/.cc-remote/config.toml，缺省字段走环境变量 + 内置默认
 *
 * P0 不依赖 toml 文件，命令行 + env var + 默认值就够。
 * P1 上云时再加 bridge_url / bridge_token / allowed_dirs。
 */
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface Config {
  localWsPort: number;
  allowedDirs: string[];
  claudeBinary: string;
  codexBinary: string;
  bridgeUrl?: string;
  bridgeToken?: string;
  configDir: string;
}

const HOME = homedir();

function expandHome(p: string): string {
  if (p === "~" || p.startsWith("~/")) return join(HOME, p.slice(2));
  return p;
}

export function loadConfig(): Config {
  const configDir = join(HOME, ".cc-remote");
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true });
  }
  return {
    localWsPort: Number(process.env.CC_REMOTE_PORT ?? 7777),
    allowedDirs: (process.env.CC_REMOTE_ALLOWED_DIRS ?? "~/Desktop,~/work")
      .split(",")
      .map((s) => expandHome(s.trim()))
      .filter(Boolean),
    claudeBinary: process.env.CC_REMOTE_CLAUDE_BIN ?? "claude",
    codexBinary: process.env.CC_REMOTE_CODEX_BIN ?? "codex",
    bridgeUrl: process.env.CC_REMOTE_BRIDGE_URL,
    bridgeToken: process.env.CC_REMOTE_BRIDGE_TOKEN,
    configDir,
  };
}

export function isCwdAllowed(cfg: Config, cwd: string): boolean {
  // 先 expand ~ 再 resolve (折叠 ../)，最后跟随 symlink。任何一步失败 = 拒绝。
  let resolved: string;
  try {
    const expanded = expandHome(cwd);
    const abs = resolve(expanded);
    resolved = existsSync(abs) ? realpathSync(abs) : abs;
  } catch {
    return false;
  }
  const allowedResolved = cfg.allowedDirs
    .map((d) => {
      try {
        const abs = resolve(d);
        return existsSync(abs) ? realpathSync(abs) : abs;
      } catch {
        return null;
      }
    })
    .filter((x): x is string => x !== null);
  return allowedResolved.some(
    (dir) => resolved === dir || resolved.startsWith(dir + "/"),
  );
}
