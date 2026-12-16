import { z } from "zod";

export const CliKindSchema = z.enum(["claude", "codex"]);
export type CliKind = z.infer<typeof CliKindSchema>;

export const SessionStatusSchema = z.enum([
  "running",
  "idle",
  "exited",
  "crashed",
  /** Phase C: 会话所属 tmux session 不存在（外部 kill / tmux server 死 / daemon 重启时 missing）。
   *  UI 灰显 + 提供 resume 按钮。store 保留 dead 占位条目以便一键 resume。 */
  "dead",
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

/**
 * Phase E: 真实的会话退出原因分类。
 *
 * - cli-exit         : claude / codex 自己退出（OOM / user /quit / 异常）
 * - tmux-killed      : 外部 `tmux kill-session` 或用户在 cc-remote UI 主动 kill
 * - tmux-server-dead : tmux server 整个挂了（`pkill tmux` / OS 杀）
 * - unknown          : 兜底（实测应该接近 0；出现意味着分类逻辑漏了哪种 case）
 *
 * 放在 types.ts（不放 protocol.ts）的原因：SessionSchema 和 ExitFrame 都要引用，
 * protocol.ts 反向导入 types.ts 会形成循环依赖。
 */
export const ExitReasonSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cli-exit"), code: z.number().int() }),
  z.object({ kind: z.literal("tmux-killed"), intentional: z.boolean().optional() }),
  z.object({ kind: z.literal("tmux-server-dead") }),
  z.object({ kind: z.literal("unknown"), detail: z.string().optional() }),
]);
export type ExitReason = z.infer<typeof ExitReasonSchema>;

export const SessionSchema = z.object({
  id: z.string().uuid(),
  cli: CliKindSchema,
  cwd: z.string(),
  alias: z.string(),
  status: SessionStatusSchema,
  pid: z.number().int(),
  createdAt: z.number().int(),
  lastActive: z.number().int(),
  /** Phase E: 退出原因（dead session 才有；live session undefined）。 */
  lastExitReason: ExitReasonSchema.optional(),
  /** Phase E: 退出时间戳（ms）。 */
  lastExitAt: z.number().int().optional(),
  /** Phase D: 是否可一键 resume（取决于 cliSessionId 是否抓到 + status === "dead" + origin !== "adopt"）。 */
  canResume: z.boolean().optional(),
  /** Phase D: canResume=false 时给 UI 显示的禁用原因。 */
  resumeDisabledReason: z.string().optional(),
});
export type Session = z.infer<typeof SessionSchema>;

export const DeviceSchema = z.object({
  id: z.string().uuid(),
  label: z.string(),
  approvedAt: z.number().int(),
  lastSeenAt: z.number().int().optional(),
});
export type Device = z.infer<typeof DeviceSchema>;
