import { z } from "zod";
import { CliKindSchema, ExitReasonSchema, SessionSchema } from "./types.ts";

/**
 * Daemon 标识：`[a-z0-9-]{1,32}`。多 daemon 联邦下用作 DO 路由 key。
 *
 * 来源：daemon 启动时 `CC_REMOTE_DAEMON_NAME` env / `cc-remote start --name <n>`。
 * 没有合法 name daemon 直接启动失败（cli-tool/cli.ts），不允许 fallback hostname。
 *
 * 字符集限制是为：
 *  1) 路由 key 防注入（不允许斜杠、空格、引号）
 *  2) 日志 / audit 防 injection
 *  3) tmux session 前缀拼接时不撞 tmux 自身的转义规则
 */
export const DaemonNameSchema = z.string().regex(/^[a-z0-9-]{1,32}$/, "must match ^[a-z0-9-]{1,32}$");
export type DaemonName = z.infer<typeof DaemonNameSchema>;

/**
 * 历史 session entry（list-history 帧返回的元数据）。
 *
 * resumable 四种状态对应不同前端 CTA：
 *   - ok              : 可直接 resume
 *   - needsAllowedDir : cwd 在硬盘上，但不在 CC_REMOTE_ALLOWED_DIRS 内，要用户加白名单
 *   - cwdMissing      : cwd 解出来了但 realpath 失败（盘移走 / 目录删了）
 *   - unknownCwd      : 完全没解出 cwd（编码歧义、jsonl 内没有 cwd 字段）
 */
export const HistoryResumableSchema = z.enum([
  "ok",
  "needsAllowedDir",
  "cwdMissing",
  "unknownCwd",
]);
export type HistoryResumable = z.infer<typeof HistoryResumableSchema>;

export const HistoryEntrySchema = z.object({
  id: z.string(),
  cli: CliKindSchema,
  cwd: z.string().nullable(),
  title: z.string(),
  lastModified: z.number().int(),
  resumable: HistoryResumableSchema,
  filePath: z.string(),
});
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

export const HistoryPreviewMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string(),
});
export type HistoryPreviewMessage = z.infer<typeof HistoryPreviewMessageSchema>;

/**
 * 完整对话单条消息（live-chat-result 帧返回）。
 *
 * 跟 HistoryPreviewMessage 的区别：
 *   - role 多了 "system"（极少出现，但 jsonl 里能见到，比如 codex 的 environment_context）
 *   - text 不限长（单条上限 50000 字符在 daemon 端截断）
 *   - 可选 ts（来源 jsonl 的 timestamp / epoch ms）
 */
export const HistoryFullMessageSchema = z.object({
  role: z.enum(["user", "assistant", "system"]),
  text: z.string(),
  ts: z.number().optional(),
});
export type HistoryFullMessage = z.infer<typeof HistoryFullMessageSchema>;

export const HistoryResumeModeSchema = z.enum(["fork", "in-place"]);
export type HistoryResumeMode = z.infer<typeof HistoryResumeModeSchema>;

/**
 * 会话启动选项（spawn 帧可选字段，向后兼容；不传 = daemon 默认行为）。
 *
 * 字段命名约定：
 *   - 不带前缀的字段 = claude / codex 共用（如 model）
 *   - permission* / dangerouslySkipPermissions = claude 专属
 *   - sandbox / askForApproval / dangerouslyBypass... = codex 专属
 *
 * daemon 不校验 model 枚举（不同版本 claude/codex 支持的 model 不同，让前端
 * 传啥转啥）；其他枚举类字段在这里收口，避免乱传非法 flag。
 */
export const SpawnOptionsSchema = z.object({
  /** claude `--permission-mode <mode>` */
  permissionMode: z
    .enum([
      "default",
      "acceptEdits",
      "bypassPermissions",
      "plan",
      "auto",
      "dontAsk",
    ])
    .optional(),
  /** claude `--dangerously-skip-permissions` */
  dangerouslySkipPermissions: z.boolean().optional(),
  /** 共用：claude `--model <name>` / codex `--model <name>`（自由字串，不限枚举） */
  model: z.string().optional(),
  /** codex `--sandbox <mode>` */
  codexSandbox: z
    .enum(["read-only", "workspace-write", "danger-full-access"])
    .optional(),
  /** codex `--ask-for-approval <policy>` */
  codexAskForApproval: z
    .enum(["untrusted", "on-failure", "on-request", "never"])
    .optional(),
  /** codex `--dangerously-bypass-approvals-and-sandbox` */
  codexDangerouslyBypass: z.boolean().optional(),
});
export type SpawnOptions = z.infer<typeof SpawnOptionsSchema>;

/**
 * WebSocket 帧协议（双向，JSON 编码，二进制数据 base64）
 *
 * 角色：
 *   - browser: 浏览器 ↔ Worker
 *   - daemon : daemon ↔ Worker (反向)
 *   - 本机 P0 模式下 browser 直连 daemon，使用同一协议
 *
 * 多 daemon 联邦字段约定（spec 2026-05-24）：
 *   - browser → daemon 控制帧均有 optional `targetDaemon: DaemonName`，DO 据此路由。
 *     兼容期内（Phase 1 ↔ Phase 2 deploy gap）老 web 不带该字段也可被路由；
 *     Phase 2 落地后 DO 内强制非空，缺失则返 error 帧。
 *   - daemon → browser 出帧均有 optional `daemonName: DaemonName`；
 *     daemon 端尽量自带，DO 在 fanout 前兜底注入（双保险，spec D4）。
 *   - 新增 `daemon-online` / `daemon-offline` 帧：DO 在 daemon WS 上下线时主动广播给所有 browser。
 */

const Base64 = z.string().regex(/^[A-Za-z0-9+/=]*$/, "must be base64");

export const FrameSchema = z.discriminatedUnion("t", [
  z.object({
    t: z.literal("hello"),
    role: z.enum(["browser", "daemon"]),
    token: z.string(),
    deviceId: z.string().uuid().optional(),
    /** daemon hello 上行带 name（兜底，Worker 主要从 query ?name= 取） */
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("hello-ok"),
  }),
  // ---- 多 daemon 联邦：daemon 上下线广播帧 ----
  z.object({
    t: z.literal("daemon-online"),
    daemonName: DaemonNameSchema,
    at: z.number().int(),
  }),
  z.object({
    t: z.literal("daemon-offline"),
    daemonName: DaemonNameSchema,
    at: z.number().int(),
    /** offline grace 期间是否还保留 sessionList 缓存（让 UI 灰态而非清空） */
    grace: z.boolean().optional(),
  }),
  z.object({
    t: z.literal("session-list"),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("session-list-result"),
    sessions: z.array(SessionSchema),
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("attach"),
    sessionId: z.string().uuid(),
    lastSeq: z.number().int().nonnegative().optional(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("attach-ok"),
    sessionId: z.string().uuid(),
    seq: z.number().int().nonnegative(),
    snapshot: Base64.optional(),
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("detach"),
    sessionId: z.string().uuid(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("data"),
    sessionId: z.string().uuid(),
    seq: z.number().int().nonnegative(),
    b64: Base64,
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("input"),
    sessionId: z.string().uuid(),
    b64: Base64,
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("resize"),
    sessionId: z.string().uuid(),
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("spawn"),
    cli: CliKindSchema,
    cwd: z.string().min(1),
    alias: z.string().optional(),
    cols: z.number().int().positive().optional(),
    rows: z.number().int().positive().optional(),
    /** 启动参数（permission mode / model / sandbox 等），不传 = daemon 默认 */
    options: SpawnOptionsSchema.optional(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("spawn-ok"),
    session: SessionSchema,
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("spawn-fail"),
    reason: z.string(),
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("kill"),
    sessionId: z.string().uuid(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("exit"),
    sessionId: z.string().uuid(),
    code: z.number().int(),
    /** Phase E: 真实退出原因分类。
     *  - 新 daemon 必发；
     *  - 旧 daemon 不发，新 web 收到 undefined 时按 "[会话退出, code=N]" 兼容文案。 */
    reason: ExitReasonSchema.optional(),
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("ping"),
    ts: z.number().int(),
  }),
  z.object({
    t: z.literal("pong"),
    ts: z.number().int(),
  }),
  z.object({
    t: z.literal("error"),
    message: z.string(),
    /** 多 daemon：标注是哪台 daemon 报的错（或 DO 路由错误） */
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("list-dirs"),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("list-dirs-result"),
    dirs: z.array(
      z.object({
        path: z.string(),
        label: z.string(),
        root: z.string(),
        kind: z.array(z.string()).optional(),
      }),
    ),
    daemonName: DaemonNameSchema.optional(),
  }),
  // ---- tmux adopt 相关（CLI-only 入口）----
  z.object({
    t: z.literal("list-tmux"),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("list-tmux-result"),
    sessions: z.array(
      z.object({
        name: z.string(),
        cwd: z.string(),
        panePid: z.number().int(),
        /** 已被 cc-remote 管理（ccr-* 前缀 或 已 adopt 过） */
        managed: z.boolean(),
      }),
    ),
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("adopt"),
    tmuxName: z.string().min(1),
    cli: CliKindSchema,
    alias: z.string().optional(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("adopt-ok"),
    session: SessionSchema,
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("adopt-fail"),
    reason: z.string(),
    daemonName: DaemonNameSchema.optional(),
  }),
  /** 强制真杀 tmux session（不论 origin） */
  z.object({
    t: z.literal("force-kill"),
    sessionId: z.string().uuid(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  // ---- 历史 session resume（方案 D：B + 轻量 preview）----
  z.object({
    t: z.literal("list-history"),
    /** 不传或 'all' = 两边都列；'claude' / 'codex' = 仅一边 */
    cli: z.enum(["claude", "codex", "all"]).optional(),
    /** 单帧最大条数，daemon 端默认 100 */
    limit: z.number().int().positive().optional(),
    /** 游标分页：只返回 mtime < beforeMtime 的条目 */
    beforeMtime: z.number().int().optional(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("list-history-result"),
    entries: z.array(HistoryEntrySchema),
    /** 还有更多（用 beforeMtime 翻下一页） */
    hasMore: z.boolean(),
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("history-preview"),
    cli: CliKindSchema,
    id: z.string(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("history-preview-result"),
    cli: CliKindSchema,
    id: z.string(),
    messages: z.array(HistoryPreviewMessageSchema),
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("resume-history"),
    cli: CliKindSchema,
    id: z.string(),
    mode: HistoryResumeModeSchema,
    cols: z.number().int().positive().optional(),
    rows: z.number().int().positive().optional(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("resume-history-ok"),
    session: SessionSchema,
    daemonName: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("resume-history-fail"),
    reason: z.string(),
    daemonName: DaemonNameSchema.optional(),
  }),
  // ---- 完整对话面板（基于当前 session 的 cwd 找活 jsonl，增量 dump）----
  z.object({
    t: z.literal("live-chat-tail"),
    /** cc-remote 当前活会话的 session id */
    sessionId: z.string().uuid(),
    /** 从第几条消息开始返回（0 = 全量）；omit = 0 */
    sinceIndex: z.number().int().nonnegative().optional(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  z.object({
    t: z.literal("live-chat-result"),
    sessionId: z.string().uuid(),
    /** false 表示找不到 jsonl 或 session 不存在；reason 给前端展示 */
    ok: z.boolean(),
    /** true = mtime 未变 + sinceIndex === totalCount，前端无需更新消息 */
    unchanged: z.boolean().optional(),
    /** 增量起点：slice 从此 index 开始（0 = 全量） */
    appendFrom: z.number().int().nonnegative().optional(),
    reason: z.string().optional(),
    cli: CliKindSchema.optional(),
    /** 命中的 jsonl 文件绝对路径（用户感知用） */
    jsonlPath: z.string().optional(),
    /** 消息列表（增量时只含 sinceIndex 之后的部分；unchanged=true 时省略） */
    messages: z.array(HistoryFullMessageSchema).optional(),
    /** 从 jsonl 解析的当前任务快照 */
    currentTasks: z.array(z.object({
      id: z.string(),
      content: z.string(),
      status: z.enum(["pending", "in_progress", "completed", "deleted"]),
      activeForm: z.string().optional(),
      owner: z.string().optional(),
    })).optional(),
    daemonName: DaemonNameSchema.optional(),
  }),
  // ---- 图片粘贴 / 上传（browser → daemon）----
  z.object({
    t: z.literal("paste-image"),
    sessionId: z.string(),
    b64: z.string(),
    mime: z.string(),
    filename: z.string().optional(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  // ---- Phase D: 一键 resume dead session ----
  /** browser → daemon：请求 resume 某条 dead 占位 session。
   *  daemon 用 store 里记录的 cliSessionId 起新 tmux + claude/codex --resume。 */
  z.object({
    t: z.literal("resume-dead"),
    sessionId: z.string().uuid(),
    targetDaemon: DaemonNameSchema.optional(),
  }),
  /** daemon → browser：resume 成功，前端跳转到 newSession.id。 */
  z.object({
    t: z.literal("resume-dead-ok"),
    /** 旧的 dead session id（前端用来定位 list 里要移除的占位） */
    oldSessionId: z.string().uuid(),
    /** 新起的 live session */
    session: SessionSchema,
    daemonName: DaemonNameSchema.optional(),
  }),
  /** daemon → browser：resume 失败（cliSessionId 缺失 / spawn 失败 / cwd 不合法等）。 */
  z.object({
    t: z.literal("resume-dead-fail"),
    sessionId: z.string().uuid(),
    reason: z.string(),
    daemonName: DaemonNameSchema.optional(),
  }),
]);

export type Frame = z.infer<typeof FrameSchema>;

export function encodeFrame(frame: Frame): string {
  return JSON.stringify(frame);
}

export function decodeFrame(raw: string): Frame {
  const obj: unknown = JSON.parse(raw);
  return FrameSchema.parse(obj);
}
