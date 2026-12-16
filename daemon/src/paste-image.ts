/**
 * 把浏览器粘贴/上传的图片落盘到 ~/.cc-remote/pastes/，返回绝对路径。
 * daemon 启动时调 cleanOldPastes() 清掉超 7 天旧文件。
 */
import { mkdirSync, writeFileSync, readdirSync, statSync, unlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

const PASTES_DIR = join(homedir(), ".cc-remote", "pastes");
const MAX_BYTES = 10 * 1024 * 1024;
const CLEAN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function ensureDir() {
  if (!existsSync(PASTES_DIR)) {
    mkdirSync(PASTES_DIR, { recursive: true, mode: 0o700 });
  }
}

export async function writePasteImage(
  b64: string,
  mime: string,
  filename?: string,
): Promise<string> {
  ensureDir();
  const buf = Buffer.from(b64, "base64");
  if (buf.length > MAX_BYTES) {
    throw new Error(`image too large: ${buf.length} > ${MAX_BYTES}`);
  }
  const ext = MIME_TO_EXT[mime] ?? (filename?.match(/\.([a-z0-9]+)$/i)?.[1] ?? "bin");
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(PASTES_DIR, `${ts}-${randomUUID().slice(0, 8)}.${ext}`);
  writeFileSync(path, buf, { mode: 0o600 });
  return path;
}

export function cleanOldPastes(): void {
  if (!existsSync(PASTES_DIR)) return;
  const now = Date.now();
  let cleaned = 0;
  try {
    for (const name of readdirSync(PASTES_DIR)) {
      const p = join(PASTES_DIR, name);
      try {
        const st = statSync(p);
        if (now - st.mtimeMs > CLEAN_AGE_MS) {
          unlinkSync(p);
          cleaned++;
        }
      } catch {}
    }
    if (cleaned > 0) {
      console.log(`[paste-image] cleaned ${cleaned} old paste files`);
    }
  } catch {}
}
