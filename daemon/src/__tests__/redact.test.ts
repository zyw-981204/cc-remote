/**
 * Unit tests for redact.ts (compatible with both node:test and bun test).
 *
 * Covers:
 *   - All 5 secret pattern categories (using synthetic mock fixtures only)
 *   - ANSI escape preservation alongside redacted secrets
 *   - Plain text passthrough
 *   - redactFrame for data frames and text control frames
 *   - Cross-chunk boundary behavior (known limitation)
 *   - Non-UTF-8 binary base64 passthrough
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { redactSecrets, redactFrame } from "../redact.ts";
import type { Frame } from "@cc-remote/shared";

// Construct synthetic mock fixtures so tests never contain credential-shaped literals.
const MOCK_SK_KEY = ["sk", "proj", "mocktest0000000000000000"].join("-");
const MOCK_GHP_PAT = ["ghp", "mocktest0000000000000000000000000000"].join("_");
const MOCK_GH_FG_PAT = ["github_pat", "00MOCKTEST", "00000000000000000000"].join("_");
const MOCK_AWS_KEY = ["AKIA", "000000000000MOCK"].join("");
const MOCK_JWT = ["eyJmockheader000", "eyJmockpayload00", "mocksignature0000"].join(".");
const MOCK_BEARER = ["Bearer", "mocktest_token_0000000000000000"].join(" ");

test("sk- key (Anthropic/OpenAI) is redacted", () => {
  const input = `OPENAI_API_KEY=${MOCK_SK_KEY} export`;
  const out = redactSecrets(input);
  assert.equal(out.includes(MOCK_SK_KEY), false);
  assert.match(out, /sk-p\[REDACTED\]0000/);
});

test("GitHub classic PAT (ghp_) is redacted", () => {
  const input = `git clone https://${MOCK_GHP_PAT}@github.com/example/repo`;
  const out = redactSecrets(input);
  assert.equal(out.includes(MOCK_GHP_PAT), false);
  assert.match(out, /ghp_\[REDACTED\]0000/);
});

test("GitHub fine-grained PAT (github_pat_) is redacted", () => {
  const input = `token=${MOCK_GH_FG_PAT}`;
  const out = redactSecrets(input);
  assert.equal(out.includes(MOCK_GH_FG_PAT), false);
  assert.match(out, /gith\[REDACTED\]0000/);
});

test("AWS access key (AKIA...) is redacted", () => {
  const input = `AWS_ACCESS_KEY_ID=${MOCK_AWS_KEY}`;
  const out = redactSecrets(input);
  assert.equal(out.includes(MOCK_AWS_KEY), false);
  assert.match(out, /AKIA\[REDACTED\]MOCK/);
});

test("JWT-like token is redacted", () => {
  const input = `Authorization: ${MOCK_JWT}`;
  const out = redactSecrets(input);
  assert.equal(out.includes(MOCK_JWT), false);
  assert.match(out, /eyJm\[REDACTED\]0000/);
});

test("Bearer header is redacted", () => {
  const input = `curl -H 'Authorization: ${MOCK_BEARER}'`;
  const out = redactSecrets(input);
  assert.equal(out.includes(MOCK_BEARER), false);
  assert.match(out, /Bear\[REDACTED\]0000/);
});

test("ANSI escapes are preserved while redacting secret", () => {
  const ansiBefore = "\x1b[31m"; // red
  const ansiAfter = "\x1b[0m"; // reset
  const mockKey = ["sk", "mocktest0000000000009999"].join("-");
  const input = `${ansiBefore}leak: ${mockKey}${ansiAfter}`;
  const out = redactSecrets(input);
  assert.equal(out.startsWith(ansiBefore), true, "leading ANSI should be preserved");
  assert.equal(out.endsWith(ansiAfter), true, "trailing ANSI should be preserved");
  assert.equal(/sk-m\[REDACTED\]9999/.test(out), true);
});

test("plain text without secrets passes through unchanged", () => {
  const input = "hello world\nthis is a normal terminal line\nls -la";
  assert.equal(redactSecrets(input), input);
});

test("redactFrame: data frame b64 payload is redacted", () => {
  const secret = ["sk", "mocktest0000000000001234"].join("-");
  const original = `echo "${secret}"\n`;
  const frame: Frame = {
    t: "data",
    sessionId: "00000000-0000-4000-8000-000000000001",
    seq: 1,
    b64: Buffer.from(original, "utf8").toString("base64"),
  };
  const out = redactFrame(frame);
  assert.equal(out.t, "data");
  if (out.t !== "data") throw new Error("unreachable");
  const decoded = Buffer.from(out.b64, "base64").toString("utf8");
  assert.equal(decoded.includes(secret), false);
  assert.match(decoded, /sk-m\[REDACTED\]1234/);
});

test("redactFrame: data frame without secret keeps b64 unchanged", () => {
  const original = "ls -la /tmp\n";
  const b64 = Buffer.from(original, "utf8").toString("base64");
  const frame: Frame = {
    t: "data",
    sessionId: "00000000-0000-4000-8000-000000000001",
    seq: 1,
    b64,
  };
  const out = redactFrame(frame);
  if (out.t !== "data") throw new Error("unreachable");
  assert.equal(out.b64, b64);
});

test("redactFrame: non-UTF-8 binary data frame passes through unchanged", () => {
  // 0xFF 0xFE 0xFD is not valid UTF-8
  const bytes = Buffer.from([0xff, 0xfe, 0xfd, 0x80, 0x81]);
  const b64 = bytes.toString("base64");
  const frame: Frame = {
    t: "data",
    sessionId: "00000000-0000-4000-8000-000000000001",
    seq: 1,
    b64,
  };
  const out = redactFrame(frame);
  if (out.t !== "data") throw new Error("unreachable");
  assert.equal(out.b64, b64, "binary stream must not be altered");
});

test("redactFrame: spawn-fail.reason is redacted", () => {
  const mockKey = ["sk", "mocktest000000000000dead"].join("-");
  const frame: Frame = {
    t: "spawn-fail",
    reason: `binary failed with key ${mockKey} in env`,
  };
  const out = redactFrame(frame);
  if (out.t !== "spawn-fail") throw new Error("unreachable");
  assert.equal(out.reason.includes(mockKey), false);
});

test("redactFrame: history-preview-result.messages is redacted", () => {
  const mockKey = ["sk", "mocktest0000000000001111"].join("-");
  const frame: Frame = {
    t: "history-preview-result",
    cli: "claude",
    id: "abc",
    messages: [
      { role: "user", text: `my key is ${mockKey}` },
      { role: "assistant", text: "ok noted" },
    ],
  };
  const out = redactFrame(frame);
  if (out.t !== "history-preview-result") throw new Error("unreachable");
  assert.equal(out.messages[0]!.text.includes(mockKey), false);
  assert.equal(out.messages[1]!.text, "ok noted");
});

test("redactFrame: non-text control frames are returned unchanged", () => {
  const frame: Frame = {
    t: "spawn-ok",
    session: {
      id: "00000000-0000-4000-8000-000000000001",
      cli: "claude",
      cwd: "/tmp",
      alias: "x",
      status: "running",
      pid: 1,
      createdAt: 0,
      lastActive: 0,
    },
  };
  const out = redactFrame(frame);
  assert.equal(out, frame);
});

test("cross-chunk boundary (known TODO): single chunk is still redacted", () => {
  const chunk1 = "leaked: sk-";
  assert.equal(redactSecrets(chunk1), chunk1);
  const chunk2 = "mocktest0000000000004XYZ";
  assert.equal(redactSecrets(chunk2), chunk2);
  const joined = chunk1 + chunk2;
  assert.equal(joined.includes(`${chunk1}${chunk2}`), true);
  assert.match(redactSecrets(joined), /sk-m\[REDACTED\]4XYZ/);
});
