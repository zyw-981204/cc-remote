/**
 * HistoryStore: 列本机 Claude/Codex 历史 jsonl，输出可 resume 的会话元数据。
 *
 * 实现策略：把"扫盘 / 解析 cwd / 抽 title / 缓存索引"全部下放给 ccfind（bash）。
 * 本模块只负责：
 *   1. 调用 `ccfind --json` 拿统一 schema 的 JSON
 *   2. 字段重映射（source cc/cdx → cli claude/codex；mtime_epoch s → ms）
 *   3. 计算 resumable 状态（结合 daemon 的 isCwdAllowed 白名单）
 *   4. 排序 + 游标分页（list 帧的 limit / beforeMtime）
 *   5. preview 仍走本地 jsonl 读取（按 mtime 缓存）—— ccfind 的 preview pane 是
 *      面向 fzf 的彩色文本，不能直接喂给 WS 帧
 *
 * ccfind 缺失时优雅降级：list() 返空 + 日志提示安装方法，**不抛** —— ws-server
 * 当前未捕获 HistoryStore 异常，throw 会污染整条 ws 通道。
 *
 * ccfind 源码与字段约定见：bin/ccfind（本仓库内）的 parse_cc / parse_codex / run_json。
 */
import { execFileSync } from "node:child_process";
import {
  readFileSync,
  statSync,
  existsSync,
  realpathSync,
  readdirSync,
  openSync,
  readSync,
  closeSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { CliKind } from "@cc-remote/shared";
import type {
  HistoryEntry,
  HistoryResumable,
  HistoryPreviewMessage,
  HistoryFullMessage,
} from "@cc-remote/shared";

/** 任务快照（从 jsonl tool_use 行解析的当前任务状态）。 */
export interface TaskSnapshot {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "deleted";
  activeForm?: string;
  owner?: string;
}
import { isCwdAllowed, type Config } from "./config";

// 优先用 cc-remote 仓库内的 bin/ccfind（从 daemon/src/ 出发：../../bin/ccfind）
// 找不到再 fallback 到 PATH 的 ccfind（兼容老安装）
function resolveCcfindBin(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoBin = join(here, "..", "..", "bin", "ccfind");
  if (existsSync(repoBin)) return repoBin;
  return "ccfind";
}
const CCFIND_BIN = resolveCcfindBin();
/** 最大 ccfind 输出体积：每条 entry ~300B，10MB 够 ~30k 条历史。 */
const CCFIND_MAX_BUFFER = 10 * 1024 * 1024;
/** preview 最多取多少条 user/assistant 消息。 */
const PREVIEW_MAX_MESSAGES = 5;
/** preview 每条文本最长截断（避免 tool result 撑爆 frame）。 */
const PREVIEW_TEXT_MAX = 400;
/** 全量对话单条文本截断（防止极端长 content 撑爆帧）。
 *  200K 对几乎所有 claude / codex 输出都够；超大的会议总结 / 整文件 dump 也覆盖。
 *  worst case 帧体积：300 × 200K ≈ 60MB —— 实测远小于这个，CF 32MB 限制理论上
 *  存在但实践中不会触发（用户实际对话从不会全是 200K 满）。 */
const FULL_CHAT_TEXT_MAX = 200_000;
/** 全量对话总条数上限（防止数千条把帧撑爆）。 */
const FULL_CHAT_MAX_MESSAGES = 300;

interface PreviewCacheEntry {
  mtime: number;
  messages: HistoryPreviewMessage[];
}

/** ccfind --json 单条原始记录。字段命名沿用 ccfind 本身。 */
interface CcfindRecord {
  source: "cc" | "cdx";
  id: string;
  cwd: string;
  mtime_epoch: number;
  title: string;
  search_aux?: string;
  path: string;
}

interface TailCacheEntry {
  mtime: number;
  totalCount: number;
  jsonlPath: string;
  currentTasks: TaskSnapshot[];
}

export class HistoryStore {
  /** key = filePath, value = { mtime, preview messages } */
  private previewCache = new Map<string, PreviewCacheEntry>();
  /** key = sessionId, value = incremental tail cache */
  private tailCache = new Map<string, TailCacheEntry>();
  /** lazy 探测 ccfind 是否在 PATH（避免每次 list 都跑 --help） */
  private ccfindOk: boolean | null = null;
  /** 用于 preview 反查 filePath：ccfind 跑过一次就缓存 id → path 映射 */
  private pathIndex = new Map<string, string>();

  constructor(private cfg: Config) {}

  /**
   * 列历史 entries。
   *
   * @param cli       过滤 cli（'all' / undefined = 不过滤）
   * @param limit     单帧最多返回多少条
   * @param beforeMtime 游标分页：只返回 mtime < beforeMtime 的
   */
  list(opts: {
    cli?: CliKind | "all";
    limit?: number;
    beforeMtime?: number;
  } = {}): { entries: HistoryEntry[]; hasMore: boolean } {
    const records = this.runCcfind(opts.cli);
    const all: HistoryEntry[] = [];
    for (const r of records) {
      const mapped = this.toHistoryEntry(r);
      if (!mapped) continue;
      all.push(mapped);
      // 顺便维护 id → path 映射，给 loadPreview 用
      this.pathIndex.set(this.indexKey(mapped.cli, mapped.id), mapped.filePath);
    }
    // ccfind 已按 mtime 倒序输出，但我们重排一遍保险（jq 解析顺序可能依赖于
    // 'sort -k4,4nr' 的 LC_ALL=C，跨平台稳一点显式排）
    all.sort((a, b) => b.lastModified - a.lastModified);

    const limit = opts.limit ?? 100;
    let filtered = all;
    if (typeof opts.beforeMtime === "number") {
      filtered = filtered.filter((e) => e.lastModified < opts.beforeMtime!);
    }
    const sliced = filtered.slice(0, limit);
    return {
      entries: sliced,
      hasMore: filtered.length > sliced.length,
    };
  }

  /**
   * 拉某个 history 的 preview（最近 N 条 user/assistant 文本）。
   * 走 mtime 缓存；命中直接返。miss 时按 cli 走对应解析器（保留原实现）。
   */
  loadPreview(
    id: string,
    cli: CliKind,
  ): { messages: HistoryPreviewMessage[] } | { error: string } {
    const filePath = this.findFilePath(id, cli);
    if (!filePath) {
      return { error: `history not found: ${cli}/${id}` };
    }
    let st;
    try {
      st = statSync(filePath);
    } catch {
      return { error: `stat failed: ${filePath}` };
    }
    const mtime = st.mtimeMs;
    const cached = this.previewCache.get(filePath);
    if (cached && cached.mtime === mtime) {
      return { messages: cached.messages };
    }
    const messages =
      cli === "claude"
        ? extractClaudePreview(filePath)
        : extractCodexPreview(filePath);
    this.previewCache.set(filePath, { mtime, messages });
    return { messages };
  }

  /**
   * 按 cwd + cli 找当前活跃 session 对应的 jsonl 文件。
   *
   * 启发式：返回该 cwd 下 mtime 最新的 jsonl（claude / codex 都持续写入活会话的 jsonl，
   * mtime 最大的一般就是当前正在跑的）。
   *
   * - claude：扫 `~/.claude/projects/<encoded-cwd>/*.jsonl`（cwd 中 `/` 换成 `-`）
   *           不递归 subagents/ 等子目录 —— 那是子 agent 的独立 jsonl，不是用户主对话流
   * - codex ：扫 `~/.codex/sessions/**\/*.jsonl`，每个第一行 session_meta.payload.cwd
   *           匹配传入 cwd 的文件中挑 mtime 最新
   *
   * 找不到返回 null。
   */
  /**
   * 找当前 session 的 live jsonl。
   *
   * @param cwd          会话 cwd
   * @param cli          claude / codex
   * @param cliSessionId （可选）daemon spawn 时 `sniffCliSessionId` 抓到的精确 id；
   *                     有的话直接走精确路径，避免同 cwd 下别的 jsonl 用 mtime 把"当前会话"挤掉。
   *                     adopt 接管 / sniff 失败的会话没有这个字段，走 mtime fallback。
   */
  findLiveJsonlForSession(
    cwd: string,
    cli: CliKind,
    cliSessionId?: string,
  ): string | null {
    if (!cwd) return null;
    if (cli === "claude") {
      if (cliSessionId) {
        const encoded = cwd.replace(/\//g, "-");
        const exact = join(homedir(), ".claude", "projects", encoded, `${cliSessionId}.jsonl`);
        if (existsSync(exact)) return exact;
        // 精确路径不存在（罕见：cliSessionId 抓到但文件被 claude 删掉/重命名）→ mtime fallback
      }
      return findClaudeJsonl(cwd);
    }
    if (cli === "codex") {
      if (cliSessionId) {
        const exact = findCodexJsonlByCliId(cliSessionId);
        if (exact) return exact;
      }
      return findCodexJsonl(cwd);
    }
    return null;
  }

  /**
   * 从 jsonl 文件提取**全量** chat 消息（不限条数，但有内置 cap）。
   *
   * 跟 loadPreview 的区别：preview 只取最近 N=5 条简短摘要，本方法返完整文本；
   * 单条 > 50000 字截断，整体 > 500 条只保留最近 500 条。
   *
   * tool_use / tool_result / 图片不渲染，跳过。
   */
  extractFullChat(filePath: string, cli: CliKind): HistoryFullMessage[] {
    if (cli === "claude") {
      return parseClaudeMessages(filePath, undefined);
    }
    if (cli === "codex") {
      return parseCodexMessages(filePath, undefined);
    }
    return [];
  }

  /**
   * 增量拉取对话消息，带 mtime 短路缓存 + 任务快照提取。
   *
   * @param sessionId  缓存 key（session 粒度）
   * @param jsonlPath  已由调用方定位好的 jsonl 绝对路径
   * @param cli        解析器类型
   * @param sinceIndex 从第几条消息开始切片返回（0 = 全量）
   */
  tailChat(
    sessionId: string,
    jsonlPath: string,
    cli: CliKind,
    sinceIndex = 0,
  ): {
    unchanged?: boolean;
    appendFrom?: number;
    messages?: HistoryFullMessage[];
    currentTasks: TaskSnapshot[];
  } {
    // 1. stat 取 mtime
    let mtime: number;
    try {
      mtime = statSync(jsonlPath).mtimeMs;
    } catch {
      return { currentTasks: [] };
    }

    // 2. mtime 短路：文件未变 且 sinceIndex 已到末尾 → unchanged
    const cached = this.tailCache.get(sessionId);
    if (
      cached &&
      cached.mtime === mtime &&
      cached.jsonlPath === jsonlPath &&
      sinceIndex === cached.totalCount
    ) {
      return { unchanged: true, currentTasks: cached.currentTasks };
    }

    // 3. 读文件（一次 IO，同时给 messages 解析和 task 提取）
    let raw: string;
    try {
      raw = readFileSync(jsonlPath, "utf8");
    } catch {
      return { currentTasks: [] };
    }
    const lines = raw.split("\n");

    // 4. 解析 messages + tasks
    const messages =
      cli === "claude"
        ? parseClaudeMessagesFromLines(lines, undefined)
        : parseCodexMessagesFromLines(lines, undefined);
    const currentTasks = extractCurrentTasks(lines);

    // 5. 更新缓存
    this.tailCache.set(sessionId, {
      mtime,
      totalCount: messages.length,
      jsonlPath,
      currentTasks,
    });

    // 6. 切片返回增量
    const slice =
      sinceIndex >= messages.length ? [] : messages.slice(sinceIndex);
    return { appendFrom: sinceIndex, messages: slice, currentTasks };
  }

  // ---- ccfind interop ----

  private ensureCcfind(): boolean {
    if (this.ccfindOk !== null) return this.ccfindOk;
    try {
      execFileSync(CCFIND_BIN, ["--help"], { stdio: "ignore" });
      this.ccfindOk = true;
    } catch {
      this.ccfindOk = false;
      console.warn(
        "[history-store] ccfind not found in PATH; history list returns empty. " +
          "Install: brew install fzf jq ripgrep && " +
          "git clone https://github.com/zyw-981204/cc-remote.git ~/cc-remote && " +
          "ln -sf ~/cc-remote/bin/ccfind ~/.local/bin/ccfind",
      );
    }
    return this.ccfindOk;
  }

  /** 跑 `ccfind --json [--source <cli>]`，返回原始记录数组。 */
  private runCcfind(cliFilter: CliKind | "all" | undefined): CcfindRecord[] {
    if (!this.ensureCcfind()) return [];
    const args = ["--json"];
    // ccfind 接受 --source cc | codex（内部映射 codex→cdx）；
    // "all" / undefined 不传 --source。
    if (cliFilter === "claude") args.push("--source", "cc");
    else if (cliFilter === "codex") args.push("--source", "codex");
    let raw: string;
    try {
      raw = execFileSync(CCFIND_BIN, args, {
        encoding: "utf8",
        maxBuffer: CCFIND_MAX_BUFFER,
        // ccfind 用 stderr 输出 "Indexing sessions..." 进度行；不传给 daemon
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (e) {
      console.warn("[history-store] ccfind failed:", (e as Error).message);
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn(
        "[history-store] ccfind JSON parse failed; output prefix:",
        raw.slice(0, 200),
      );
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const out: CcfindRecord[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      if (r.source !== "cc" && r.source !== "cdx") continue;
      if (typeof r.id !== "string") continue;
      if (typeof r.mtime_epoch !== "number") continue;
      if (typeof r.path !== "string") continue;
      out.push({
        source: r.source,
        id: r.id,
        cwd: typeof r.cwd === "string" ? r.cwd : "",
        mtime_epoch: r.mtime_epoch,
        title: typeof r.title === "string" ? r.title : "",
        search_aux: typeof r.search_aux === "string" ? r.search_aux : undefined,
        path: r.path,
      });
    }
    return out;
  }

  /** ccfind record → HistoryEntry（含 resumable 判定）。返 null = 应跳过。 */
  private toHistoryEntry(r: CcfindRecord): HistoryEntry | null {
    const cli: CliKind = r.source === "cc" ? "claude" : "codex";
    const cwd = r.cwd.length > 0 ? r.cwd : null;
    return {
      id: r.id,
      cli,
      cwd,
      title: r.title || "(no title)",
      lastModified: Math.floor(r.mtime_epoch * 1000),
      resumable: this.resumableStatus(cwd),
      filePath: r.path,
    };
  }

  private resumableStatus(cwd: string | null): HistoryResumable {
    if (cwd === null) return "unknownCwd";
    let real: string;
    try {
      real = existsSync(cwd) ? realpathSync(cwd) : "";
    } catch {
      real = "";
    }
    if (!real) return "cwdMissing";
    if (!isCwdAllowed(this.cfg, real)) return "needsAllowedDir";
    return "ok";
  }

  // ---- preview helpers ----

  private indexKey(cli: CliKind, id: string): string {
    return `${cli}:${id}`;
  }

  /**
   * 反查 jsonl 路径。优先用 list() 阶段建好的内存索引；miss 时拉一次 ccfind
   * （限定 cli）补全。这条路径对用户感知不重要 —— preview 总在 list 之后。
   */
  private findFilePath(id: string, cli: CliKind): string | null {
    const key = this.indexKey(cli, id);
    const cached = this.pathIndex.get(key);
    if (cached && existsSync(cached)) return cached;
    // miss：重新拉一次 ccfind，限定 cli 过滤
    const records = this.runCcfind(cli);
    for (const r of records) {
      const rCli: CliKind = r.source === "cc" ? "claude" : "codex";
      this.pathIndex.set(this.indexKey(rCli, r.id), r.path);
    }
    return this.pathIndex.get(key) ?? null;
  }
}

// ---- jsonl parsers（preview / full chat 共用底层） ----

function tryParseJson(line: string): unknown {
  if (!line || line[0] !== "{") return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** Claude jsonl: 抽 user/assistant 消息文本。 */
function extractClaudePreview(filePath: string): HistoryPreviewMessage[] {
  // preview 模式：单条截 PREVIEW_TEXT_MAX，把多空白折叠成一个空格，仅保留最近 N 条。
  const full = parseClaudeMessages(filePath, undefined);
  const out: HistoryPreviewMessage[] = [];
  for (const m of full) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    let t = m.text.replace(/\s+/g, " ").trim();
    if (!t) continue;
    if (t.length > PREVIEW_TEXT_MAX) t = t.slice(0, PREVIEW_TEXT_MAX) + "…";
    out.push({ role: m.role, text: t });
  }
  return out.slice(-PREVIEW_MAX_MESSAGES);
}

/** Codex jsonl: 抽 user/assistant 消息文本。 */
function extractCodexPreview(filePath: string): HistoryPreviewMessage[] {
  const full = parseCodexMessages(filePath, undefined);
  const out: HistoryPreviewMessage[] = [];
  for (const m of full) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    let t = m.text.replace(/\s+/g, " ").trim();
    if (!t) continue;
    if (t.length > PREVIEW_TEXT_MAX) t = t.slice(0, PREVIEW_TEXT_MAX) + "…";
    out.push({ role: m.role, text: t });
  }
  return out.slice(-PREVIEW_MAX_MESSAGES);
}

/**
 * 解析 Claude jsonl 为完整消息流（user / assistant，不含 tool_use / tool_result / 图片）。
 *
 * 与 preview 不同：
 *   - 不折叠空白
 *   - 单条按 FULL_CHAT_TEXT_MAX 截断
 *   - 整体保留最后 FULL_CHAT_MAX_MESSAGES 条
 *
 * limit 参数预留给未来想拉前 N 条的场景；目前调用方都不传。
 */
function parseClaudeMessages(
  filePath: string,
  limit: number | undefined,
): HistoryFullMessage[] {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  return parseClaudeMessagesFromLines(raw.split("\n"), limit);
}

/** 从已分行的 claude jsonl 内容解析完整消息流（供 tailChat 一次 IO 复用）。 */
function parseClaudeMessagesFromLines(
  lines: string[],
  limit: number | undefined,
): HistoryFullMessage[] {
  const msgs: HistoryFullMessage[] = [];
  for (const line of lines) {
    if (!line) continue;
    const obj = tryParseJson(line);
    if (!obj || typeof obj !== "object") continue;
    const o = obj as Record<string, unknown>;
    if (o.type !== "user" && o.type !== "assistant") continue;
    const m = o.message as Record<string, unknown> | undefined;
    if (!m) continue;
    const role: HistoryFullMessage["role"] =
      m.role === "assistant" ? "assistant" : "user";
    const content = m.content;
    let text = "";
    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        // 只保留纯 text；tool_use / tool_result / image 跳过
        if (p.type === "text" && typeof p.text === "string") {
          parts.push(p.text);
        }
      }
      text = parts.join("\n");
    }
    text = text.trim();
    if (!text) continue;
    if (text.length > FULL_CHAT_TEXT_MAX) {
      text = text.slice(0, FULL_CHAT_TEXT_MAX) + "\n…(truncated)";
    }
    let ts: number | undefined;
    const tsRaw = o.timestamp;
    if (typeof tsRaw === "string") {
      const n = Date.parse(tsRaw);
      if (!Number.isNaN(n)) ts = n;
    } else if (typeof tsRaw === "number") {
      ts = tsRaw;
    }
    msgs.push(ts !== undefined ? { role, text, ts } : { role, text });
  }
  return capMessages(msgs, limit);
}

/** 解析 Codex jsonl 为完整消息流。 */
function parseCodexMessages(
  filePath: string,
  limit: number | undefined,
): HistoryFullMessage[] {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  return parseCodexMessagesFromLines(raw.split("\n"), limit);
}

/** 从已分行的 codex jsonl 内容解析完整消息流（供 tailChat 一次 IO 复用）。 */
function parseCodexMessagesFromLines(
  lines: string[],
  limit: number | undefined,
): HistoryFullMessage[] {
  const msgs: HistoryFullMessage[] = [];
  for (const line of lines) {
    if (!line) continue;
    const obj = tryParseJson(line);
    if (!obj || typeof obj !== "object") continue;
    const o = obj as Record<string, unknown>;
    if (o.type !== "response_item") continue;
    const payload = o.payload as Record<string, unknown> | undefined;
    if (!payload) continue;
    if (payload.type !== "message") continue;
    let role: HistoryFullMessage["role"];
    if (payload.role === "assistant") role = "assistant";
    else if (payload.role === "system") role = "system";
    else role = "user";
    const content = payload.content;
    if (!Array.isArray(content)) continue;
    const parts: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (
        (p.type === "input_text" || p.type === "text" || p.type === "output_text") &&
        typeof p.text === "string"
      ) {
        parts.push(p.text);
      }
    }
    let text = parts.join("\n").trim();
    if (!text) continue;
    if (text.length > FULL_CHAT_TEXT_MAX) {
      text = text.slice(0, FULL_CHAT_TEXT_MAX) + "\n…(truncated)";
    }
    let ts: number | undefined;
    const tsRaw = o.timestamp;
    if (typeof tsRaw === "string") {
      const n = Date.parse(tsRaw);
      if (!Number.isNaN(n)) ts = n;
    } else if (typeof tsRaw === "number") {
      ts = tsRaw;
    }
    msgs.push(ts !== undefined ? { role, text, ts } : { role, text });
  }
  return capMessages(msgs, limit);
}

/**
 * 从 jsonl 原始行解析当前任务列表。
 *
 * 两种格式都支持：
 * - TodoWrite：找最新一条 tool_use name=TodoWrite，input.todos 是全量快照
 * - TaskCreate/TaskUpdate：正序回放所有 task 操作，重建 state
 */
function extractCurrentTasks(rawLines: string[]): TaskSnapshot[] {
  // 1. 先尝试 TodoWrite（找最新一条，从后往前扫）
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const line = rawLines[i];
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const content = obj?.message
        ? (obj.message as Record<string, unknown>)?.content
        : undefined;
      if (!Array.isArray(content)) continue;
      for (const c of content as Record<string, unknown>[]) {
        if (c?.type === "tool_use" && c?.name === "TodoWrite") {
          const todos = (c?.input as Record<string, unknown>)?.todos;
          if (Array.isArray(todos)) {
            return (todos as Record<string, unknown>[]).map((t, idx) => ({
              id: String(idx),
              content: String(t.content ?? ""),
              status: (t.status === "in_progress" || t.status === "completed"
                ? t.status
                : "pending") as TaskSnapshot["status"],
              activeForm: typeof t.activeForm === "string" ? t.activeForm : undefined,
            }));
          }
        }
      }
    } catch {
      // ignore parse errors
    }
  }

  // 2. 没 TodoWrite → 回放 TaskCreate / TaskUpdate
  const taskMap = new Map<string, TaskSnapshot>();
  for (const line of rawLines) {
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const content = obj?.message
        ? (obj.message as Record<string, unknown>)?.content
        : undefined;
      if (!Array.isArray(content)) continue;
      for (const c of content as Record<string, unknown>[]) {
        if ((c as Record<string, unknown>)?.type !== "tool_use") continue;
        const name = (c as Record<string, unknown>)?.name;
        const input = (c as Record<string, unknown>)?.input as Record<string, unknown> | undefined;
        if (name === "TaskCreate") {
          const subject = input?.subject ?? input?.title;
          if (subject) {
            const id = String((c as Record<string, unknown>)?.id ?? taskMap.size + 1);
            taskMap.set(id, {
              id,
              content: String(subject),
              status: "pending",
            });
          }
        } else if (name === "TaskUpdate") {
          const taskId = String(input?.taskId ?? "");
          if (!taskId) continue;
          const existing = taskMap.get(taskId);
          if (existing) {
            if (input?.status) {
              existing.status = input.status as TaskSnapshot["status"];
            }
            if (input?.owner !== undefined) {
              existing.owner = String(input.owner);
            }
          } else {
            taskMap.set(taskId, {
              id: taskId,
              content: `(unknown task ${taskId})`,
              status: (input?.status as TaskSnapshot["status"]) ?? "pending",
              owner: input?.owner !== undefined ? String(input.owner) : undefined,
            });
          }
        }
      }
    } catch {
      // ignore parse errors
    }
  }
  return Array.from(taskMap.values()).filter((t) => t.status !== "deleted");
}

function capMessages(
  msgs: HistoryFullMessage[],
  limit: number | undefined,
): HistoryFullMessage[] {
  const max = typeof limit === "number" ? limit : FULL_CHAT_MAX_MESSAGES;
  if (msgs.length <= max) return msgs;
  return msgs.slice(-max);
}

// ---- jsonl path discovery（按 cwd + cli 找当前活 jsonl） ----

/**
 * Claude 的 jsonl 路径约定：`~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`
 * 其中 encoded-cwd = cwd 中的 `/` 全部替换为 `-`（不去掉前导 `-`）。
 * Example: `/Users/alice/projects/demo` → `-Users-alice-projects-demo`
 *
 * 现实里同一目录下会有多个 jsonl（每次启动一个）；活会话对应 mtime 最大的那个。
 * 不递归扫子目录（subagents/* 是 sub-agent 的独立流，不是用户主对话）。
 */
function findClaudeJsonl(cwd: string): string | null {
  const encoded = cwd.replace(/\//g, "-");
  const dir = join(homedir(), ".claude", "projects", encoded);
  if (!existsSync(dir)) return null;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  let bestPath: string | null = null;
  let bestMtime = -1;
  for (const name of entries) {
    if (!name.endsWith(".jsonl")) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      if (st.mtimeMs > bestMtime) {
        bestMtime = st.mtimeMs;
        bestPath = full;
      }
    } catch {
      continue;
    }
  }
  return bestPath;
}

/**
 * Codex 的 jsonl 路径不按 cwd 分目录（按年/月/日分），必须读首行 session_meta
 * 才知道 cwd。扫整个 `~/.codex/sessions/**\/*.jsonl`，匹配 cwd 后挑 mtime 最大。
 *
 * 性能：codex jsonl 数量一般 ~百级；这里只 head 第一行做匹配，可接受。
 * 如果未来量级上去再加 ~/.codex/session_index.jsonl 之类索引。
 */
/**
 * 按 cliSessionId 在 ~/.codex/sessions/** 找 jsonl。
 * codex 文件名格式：`rollout-<ts>-<sessionId>.jsonl`，所以匹配「文件名以 -<id>.jsonl 结尾」。
 */
function findCodexJsonlByCliId(cliSessionId: string): string | null {
  const root = join(homedir(), ".codex", "sessions");
  if (!existsSync(root)) return null;
  const files: string[] = [];
  walkJsonlRecursive(root, files);
  const suffix = `-${cliSessionId}.jsonl`;
  for (const f of files) {
    if (f.endsWith(suffix)) return f;
  }
  return null;
}

function findCodexJsonl(cwd: string): string | null {
  const root = join(homedir(), ".codex", "sessions");
  if (!existsSync(root)) return null;
  const files: string[] = [];
  walkJsonlRecursive(root, files);
  let bestPath: string | null = null;
  let bestMtime = -1;
  for (const f of files) {
    try {
      const st = statSync(f);
      if (!st.isFile()) continue;
      // 取首行解析 cwd —— 但 readFileSync(small) 比 fs.read+buf 简单且足够快
      const firstLine = readFirstLine(f);
      if (!firstLine) continue;
      const obj = tryParseJson(firstLine);
      if (!obj || typeof obj !== "object") continue;
      const o = obj as Record<string, unknown>;
      if (o.type !== "session_meta") continue;
      const payload = o.payload as Record<string, unknown> | undefined;
      if (!payload) continue;
      if (payload.cwd !== cwd) continue;
      if (st.mtimeMs > bestMtime) {
        bestMtime = st.mtimeMs;
        bestPath = f;
      }
    } catch {
      continue;
    }
  }
  return bestPath;
}

function walkJsonlRecursive(dir: string, out: string[]): void {
  let entries: { name: string; isDirectory: () => boolean; isFile: () => boolean }[];
  try {
    entries = readdirSync(dir, { withFileTypes: true }) as unknown as {
      name: string;
      isDirectory: () => boolean;
      isFile: () => boolean;
    }[];
  } catch {
    return;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      walkJsonlRecursive(full, out);
    } else if (e.isFile() && e.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
}

/**
 * 读取文件的第一行（最多 64KB；codex session_meta 行内嵌 base_instructions
 * 长文本经常超 10KB，需要够大）。流式读，不会把整个 jsonl 拉进内存。
 */
function readFirstLine(filePath: string): string | null {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(64 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return null;
    const slice = buf.subarray(0, n).toString("utf8");
    const nl = slice.indexOf("\n");
    return nl === -1 ? slice : slice.slice(0, nl);
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }
}
