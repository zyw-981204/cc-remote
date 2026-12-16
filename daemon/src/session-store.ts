/**
 * session 元数据持久化：~/.cc-remote/sessions.json
 *
 * spawn 时立刻 append，daemon 重启时读出来用于把 tmux 里的 ccr-* session
 * 对应回 cc-remote 的 sessionId / alias / cli / cwd。
 *
 * 没用一行一 JSON（NDJSON）是因为我们需要 prune 已经死掉的条目，整个 array 重写最简单。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CliKind, ExitReason } from "@cc-remote/shared";

export interface StoredSessionMeta {
  id: string;
  cli: CliKind;
  cwd: string;
  alias: string;
  createdAt: number;
  /** tmux session 名字（tmuxAvailable 才有；否则没意义 = daemon 重启就死） */
  tmuxName?: string;
  /**
   * 来源：'spawn' = cc-remote 自己起的 ccr-* session；
   *      'adopt' = 接管的外部 tmux session（tmuxName 是原始名，不带 ccr- 前缀）
   * 缺省视为 'spawn'，向后兼容旧 sessions.json。
   */
  origin?: "spawn" | "adopt";
  /**
   * 所属 daemon 标识（多 daemon 联邦 Phase 3 新增）。
   * 缺省视为 legacy（旧 sessions.json 没有该字段），仍恢复但 warn log。
   * restore 时按此字段过滤，防止 daemon 改名后 restore 别 daemon 的 session。
   */
  daemonName?: string;
  /** 会话状态；缺省视为 'running'（向后兼容旧 sessions.json）。 */
  status?: "running" | "dead";
  /** 退出原因（Phase E 真实分类后填入）。 */
  lastExitReason?: ExitReason;
  /** 退出时间戳（ms）。 */
  lastExitAt?: number;
  /** claude/codex 自己的 jsonl session id（spawn 后 best-effort 抓取）。 */
  cliSessionId?: string;
}

export class SessionStore {
  private path: string;
  private items: StoredSessionMeta[] = [];
  private loadFailed = false;
  /**
   * 当前 daemon 名称。构造时注入。
   * undefined = 未设置（单 daemon 旧模式，兼容期）。
   */
  private readonly daemonName: string | undefined;

  /** True if sessions.json failed to parse on load (corrupt file). */
  hasLoadFailed(): boolean { return this.loadFailed; }

  constructor(configDir: string, daemonName?: string) {
    this.path = join(configDir, "sessions.json");
    this.daemonName = daemonName;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.path)) {
      this.items = [];
      return;
    }
    try {
      const raw = readFileSync(this.path, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const allItems: StoredSessionMeta[] = parsed
          .filter(
            (x) =>
              x &&
              typeof x.id === "string" &&
              typeof x.cwd === "string" &&
              typeof x.alias === "string" &&
              (x.cli === "claude" || x.cli === "codex"),
          )
          .map((x) => {
            // 老 sessions.json 没有 origin 字段，统一视为 'spawn'
            const origin: "spawn" | "adopt" = x.origin === "adopt" ? "adopt" : "spawn";
            // lastExitReason migration: string (legacy Phase D) → ExitReason object
            let lastExitReason: ExitReason | undefined = x.lastExitReason;
            if (typeof lastExitReason === "string") {
              try {
                lastExitReason = JSON.parse(lastExitReason) as ExitReason;
              } catch {
                lastExitReason = undefined;
              }
            }
            return { ...x, origin, lastExitReason };
          });

        // 按 daemonName 过滤：防止 daemon 改名后 restore 别 daemon 的 session
        if (this.daemonName) {
          this.items = allItems.filter((x) => {
            if (!x.daemonName) {
              // legacy 条目（无 daemonName 字段）：仍恢复 + warn log，避免用户升级时丢 session
              // eslint-disable-next-line no-console
              console.warn(
                JSON.stringify({
                  level: "warn",
                  msg: "session-store: legacy entry without daemonName, restoring anyway",
                  sessionId: x.id,
                  alias: x.alias,
                  ts: new Date().toISOString(),
                }),
              );
              return true;
            }
            return x.daemonName === this.daemonName;
          });
        } else {
          this.items = allItems;
        }
      } else {
        this.items = [];
      }
    } catch (e) {
      // 隔离损坏文件，保留证据供调试
      try {
        const backup = `${this.path}.corrupt-${Date.now()}`;
        renameSync(this.path, backup);
        // eslint-disable-next-line no-console
        console.error(
          JSON.stringify({
            level: "error",
            msg: "session-store: corrupt sessions.json moved to backup",
            backup,
            err: (e as Error).message,
            ts: new Date().toISOString(),
          }),
        );
      } catch {
        // ignore rename failure (e.g. already gone)
      }
      this.loadFailed = true;
      this.items = [];
    }
  }

  private flush(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = this.path + ".tmp";
      writeFileSync(tmp, JSON.stringify(this.items, null, 2), "utf8");
      renameSync(tmp, this.path); // POSIX rename is atomic
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[session-store] flush failed:", (e as Error).message);
    }
  }

  list(): StoredSessionMeta[] {
    return [...this.items];
  }

  get(id: string): StoredSessionMeta | undefined {
    return this.items.find((x) => x.id === id);
  }

  upsert(meta: StoredSessionMeta): void {
    const i = this.items.findIndex((x) => x.id === meta.id);
    if (i >= 0) this.items[i] = meta;
    else this.items.push(meta);
    this.flush();
  }

  remove(id: string): void {
    const before = this.items.length;
    this.items = this.items.filter((x) => x.id !== id);
    if (this.items.length !== before) this.flush();
  }

  /** 只保留传入 id 集合内的条目（daemon 启动时清扫和 tmux 不一致的脏数据）。 */
  keepOnly(ids: Set<string>): void {
    const before = this.items.length;
    this.items = this.items.filter((x) => ids.has(x.id));
    if (this.items.length !== before) this.flush();
  }
}
