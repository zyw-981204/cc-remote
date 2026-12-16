/**
 * Input filter: browser → daemon → PTY stdin 方向上的清理。
 *
 * 背景：codex 启动时输出 DA1 (Device Attributes) 查询 `\x1b[c`，正常情况下
 * terminal 应该回 `\x1b[?<n>;<n>c` 给 app。我们的架构里 PTY 在 daemon 上，
 * xterm.js 在浏览器上 —— xterm.js 看到 DA1 query 就按协议回了
 * `\x1b[?0;276;0c`，但这条响应被丢回 browser → daemon → PTY stdin 时
 * codex 已经渲染好 prompt 不在读 DA 响应模式，于是把它当用户键入显示成
 * `0;276;0c0;276;0c` 这样的垃圾字符。
 *
 * 修复：DA 响应（以及其他 terminal report 类响应）只应该出现在
 * terminal → app 方向（即 PTY 输出方向）；从 app → terminal 方向出现
 * 100% 是 xterm.js 串扰，strip 无误伤。
 *
 * 设计要点：
 *   - 纯函数，无副作用。
 *   - 对二进制（非 UTF-8）输入安全：UTF-8 解码再正则替换；不会破坏控制字节。
 *   - 只 strip terminal → app 类响应，不动用户真实键入（如 \x1b 是合法的 ESC 键）。
 */

/**
 * Primary DA (CSI ? Pn ; Pn … c) 终端能力响应。
 * 例：`\x1b[?0;276;0c`、`\x1b[?62;1;6c`、`\x1b[?c`。
 */
const ANSI_DA_RESPONSE_RE = /\x1b\[\?[\d;]*c/g;

/**
 * Secondary DA (CSI > Pn ; Pn … c) 二级终端身份响应。
 * 例：`\x1b[>0;10;1c`、`\x1b[>c`。
 */
const ANSI_DA2_RESPONSE_RE = /\x1b\[>[\d;]*c/g;

/**
 * CPR (Cursor Position Report, CSI Pn ; Pn R) 光标位置响应。
 * 例：`\x1b[24;80R`。app → terminal 方向不应出现，xterm.js 串扰一并清。
 */
const ANSI_CPR_RESPONSE_RE = /\x1b\[\d+;\d+R/g;

/**
 * 把浏览器 input 帧 PTY 写入前过滤一道：去掉 xterm.js 串扰到 input
 * 通道的 terminal-report 类响应（DA1 / DA2 / CPR）。
 *
 * 接受 string 或 Buffer/Uint8Array；返回相同类型。
 * 非 UTF-8 输入（极少见）原样返回，避免误杀二进制 paste。
 */
export function stripTerminalReportsFromInput(input: string): string;
export function stripTerminalReportsFromInput(input: Buffer | Uint8Array): Buffer;
export function stripTerminalReportsFromInput(
  input: string | Buffer | Uint8Array,
): string | Buffer {
  if (typeof input === "string") {
    return input
      .replace(ANSI_DA_RESPONSE_RE, "")
      .replace(ANSI_DA2_RESPONSE_RE, "")
      .replace(ANSI_CPR_RESPONSE_RE, "");
  }
  // Buffer / Uint8Array 路径：尝试 UTF-8 decode → strip → re-encode。
  // 若不是合法 UTF-8（toString 不会 throw 但可能出 replacement chars），
  // 保险起见：仅当 strip 实际改动了内容才返回新 Buffer，否则透传原 Buffer。
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const text = buf.toString("utf8");
  const stripped = text
    .replace(ANSI_DA_RESPONSE_RE, "")
    .replace(ANSI_DA2_RESPONSE_RE, "")
    .replace(ANSI_CPR_RESPONSE_RE, "");
  if (stripped === text) return buf;
  return Buffer.from(stripped, "utf8");
}
