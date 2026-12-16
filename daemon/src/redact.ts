/**
 * Secret 脱敏：daemon → worker 这一段经过 CF 边缘，
 * spec 「安全红线」§7 要求 daemon 在把 PTY 输出推到云之前，
 * 把常见的 5 种 secret pattern 替换成 [REDACTED]（保留首尾 4 字符方便用户定位）。
 *
 * 已知 false negative：跨 chunk 的 secret（PTY 输出按 ~4KB chunk 流，
 * 一条 `sk-...` 可能被切成两段先后到达）暂不处理。
 * TODO: 引入 per-pipe rolling buffer，flush 前保留尾部最长 secret 长度的字节
 *       做下一帧 prepend，但要小心 ANSI 转义切断 + UTF-8 不完整字节序列。
 *
 * 设计要点：
 *   - 纯函数，无副作用，便于单测。
 *   - 对二进制（非 UTF-8）流直接放过原始 b64，不要 throw 而误杀用户输出。
 *   - ANSI 转义保持不变（正则不匹配控制字符）。
 */

import type { Frame } from "@cc-remote/shared";

/**
 * 5 种 pattern。顺序无所谓——不会互相重叠（除了 JWT 可能跟其他长串撞，
 * 但 JWT 必须 `eyJ` 开头 + 3 段点分，碰撞概率忽略不计）。
 *
 * 每条规则单独命名是为了出问题时方便定位（万一以后要加白名单）。
 */
interface RedactRule {
  name: string;
  re: RegExp;
}

const RULES: RedactRule[] = [
  // 1) Anthropic / OpenAI 风格 key：sk- 开头 + 20+ 字符
  { name: "sk-key", re: /sk-[A-Za-z0-9_-]{20,}/g },
  // 2a) GitHub classic PAT
  { name: "github-pat", re: /ghp_[A-Za-z0-9]{36,}/g },
  // 2b) GitHub fine-grained PAT
  { name: "github-pat-fg", re: /github_pat_[A-Za-z0-9_]{20,}/g },
  // 3) AWS access key
  { name: "aws-akia", re: /AKIA[0-9A-Z]{16}/g },
  // 4) JWT-like：eyJ 开头 + 三段 base64url 点分
  {
    name: "jwt",
    re: /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  // 5) HTTP Authorization Bearer header
  { name: "bearer", re: /Bearer\s+[A-Za-z0-9._-]{20,}/g },
];

/**
 * 保留首尾 4 字符的 redact 形式。<8 字符时退化为全 [REDACTED]
 * 以免泄漏整段 secret（小串撞上规则也基本是误判，留首尾意义不大）。
 *
 * 对 `Bearer xxx` 这类带前缀的 token：整个 match 当作 secret 处理，
 * 用户看到 `Bear[REDACTED]xxxx` 也能识别是 Bearer header。
 */
function mask(match: string): string {
  if (match.length < 8) return "[REDACTED]";
  const head = match.slice(0, 4);
  const tail = match.slice(-4);
  return `${head}[REDACTED]${tail}`;
}

/**
 * 在 UTF-8 文本里把 5 种 secret pattern 替换成 mask 形式。
 * 无 secret 时原样返回（不分配新字符串，依赖 String#replace 的行为）。
 */
export function redactSecrets(text: string): string {
  let out = text;
  for (const rule of RULES) {
    out = out.replace(rule.re, mask);
  }
  return out;
}

/**
 * 把 base64 编码的 PTY 字节流过滤一遍 secret。
 *
 * 失败兜底：base64 decode / utf-8 decode 不抛错（Node 的 Buffer.toString
 * 对非法 UTF-8 会替换成 U+FFFD，再 encode 回去就破坏了原始二进制）。
 * 所以这里检测 round-trip：decode → re-encode 后 base64 不一致说明原始不是
 * 干净 UTF-8（例如用户在终端 cat 二进制），直接放过原值。
 */
function redactDataB64(b64: string): string {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(b64, "base64");
  } catch {
    return b64;
  }
  const text = bytes.toString("utf8");
  // round-trip 检查：utf8 decode 遇到非法字节会替换成 U+FFFD，
  // 再 encode 长度会变化或字节不同 → 说明不是 UTF-8 文本，放过。
  const roundTrip = Buffer.from(text, "utf8");
  if (roundTrip.length !== bytes.length || !roundTrip.equals(bytes)) {
    return b64;
  }
  const redacted = redactSecrets(text);
  if (redacted === text) return b64;
  return Buffer.from(redacted, "utf8").toString("base64");
}

/**
 * 对 frame 应用脱敏。仅修改可能携带 secret 的文本/数据字段。
 *
 * 主目标：data 帧（PTY 输出）。
 * 副目标：附带文本字段的控制帧（spawn-fail.reason / history 消息 / live-chat
 * 消息 / error.message 等）—— 用户也可能在 prompt 里粘了 key 又被回显到这些通道。
 *
 * 不动 browser → daemon 方向的帧（input / spawn / kill / resize 等），
 * 但 redactFrame 仅在 cloud-ws.ts 的 send 出口被调用，所以方向是有保证的。
 */
export function redactFrame(frame: Frame): Frame {
  switch (frame.t) {
    case "data": {
      const newB64 = redactDataB64(frame.b64);
      if (newB64 === frame.b64) return frame;
      return { ...frame, b64: newB64 };
    }
    case "spawn-fail":
    case "adopt-fail":
    case "resume-history-fail":
      return { ...frame, reason: redactSecrets(frame.reason) };
    case "error":
      return { ...frame, message: redactSecrets(frame.message) };
    case "history-preview-result":
      return {
        ...frame,
        messages: frame.messages.map((m) => ({
          ...m,
          text: redactSecrets(m.text),
        })),
      };
    case "live-chat-result":
      return {
        ...frame,
        reason: frame.reason ? redactSecrets(frame.reason) : frame.reason,
        messages: frame.messages
          ? frame.messages.map((m) => ({
              ...m,
              text: redactSecrets(m.text),
            }))
          : undefined,
      };
    default:
      return frame;
  }
}
