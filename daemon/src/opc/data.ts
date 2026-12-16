/**
 * 文件系统读 OPC（one-person-company）仓库结构：
 *   {OPC_DIR}/company/products/<slug>/charter.md
 *   {OPC_DIR}/company/products/<slug>/journal/events.jsonl
 *   {OPC_DIR}/company/decisions/<file>.md
 *   {OPC_DIR}/company/lessons/INDEX.md
 *   {OPC_DIR}/company/proposals/<file>.md
 *
 * 行为复刻自 `apps/console/server/data.ts`（OPC 自带 console）。
 * 改动：路径来源 = 显式 env `OPC_DIR`（未设置时默认禁用 OPC viewer，不假设 `~/one-person-company` 存在）；
 *      校验 + 容错 + jsonl 部分写 tolerant 解析行为保持一致。
 */
import { promises as fs } from "node:fs";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
  DecisionSummary,
  JournalEvent,
  Product,
  ProposalSummary,
  Status,
  Tier,
} from "./types";

const HOME = homedir();

function expandHome(p: string): string {
  if (p === "~" || p.startsWith("~/")) return join(HOME, p.slice(2));
  return p;
}

/**
 * OPC 根目录（包含 `company/` 子目录的那一层）。
 * 仅在显式设置 `OPC_DIR` 环境变量时启用；未设置返回 null（默认禁用）。
 */
export function resolveOpcDir(): string | null {
  const fromEnv = process.env.OPC_DIR?.trim();
  if (!fromEnv) return null;
  return resolve(expandHome(fromEnv));
}

export function resolveCompanyDir(): string | null {
  const opcDir = resolveOpcDir();
  if (!opcDir) return null;
  return join(opcDir, "company");
}

/** 启动时校验：目录在 + 有 company 子目录。未启用或错就返回原因，不挂。 */
export function validateOpcDir(opcDir: string | null): { ok: boolean; reason?: string } {
  if (!opcDir) return { ok: false, reason: "OPC_DIR not set (disabled)" };
  if (!existsSync(opcDir)) return { ok: false, reason: `OPC_DIR not found: ${opcDir}` };
  const company = join(opcDir, "company");
  if (!existsSync(company))
    return { ok: false, reason: `no company/ under OPC_DIR: ${opcDir}` };
  return { ok: true };
}

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

export function isSafeSegment(s: string): boolean {
  return SAFE_SEGMENT.test(s) && !s.includes("..");
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function safeReadFile(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, "utf8");
  } catch {
    return null;
  }
}

async function safeReadDir(p: string): Promise<string[]> {
  try {
    return await fs.readdir(p);
  } catch {
    return [];
  }
}

function parseCharter(markdown: string): { title: string | null; tier: Tier } {
  let title: string | null = null;
  for (const line of markdown.split("\n")) {
    const m = line.match(/^#\s+(.+?)\s*$/);
    if (m && m[1]) {
      title = m[1].trim();
      break;
    }
  }
  const tierMatch = markdown.match(/tier\s*[:：]\s*(tiny|standard|full)/i);
  let tier: Tier = "unknown";
  if (tierMatch && tierMatch[1]) {
    tier = tierMatch[1].toLowerCase() as Tier;
  } else {
    // Charter 偶尔在 "## 档位" 下用 `**full**` 之类的写法
    const bold = markdown.match(/\*\*(tiny|standard|full)\*\*/i);
    if (bold && bold[1]) tier = bold[1].toLowerCase() as Tier;
  }
  return { title, tier };
}

export async function readJournal(productDir: string): Promise<JournalEvent[]> {
  const file = join(productDir, "journal", "events.jsonl");
  const raw = await safeReadFile(file);
  if (!raw) return [];
  const out: JournalEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      out.push({
        event_id: String(obj.event_id ?? ""),
        seq: Number(obj.seq ?? 0),
        ts: String(obj.ts ?? ""),
        actor: String(obj.actor ?? ""),
        action: String(obj.action ?? ""),
        target: obj.target ?? null,
        stage: obj.stage ?? null,
        task_id: obj.task_id ?? null,
        ref: obj.ref ?? null,
        summary: String(obj.summary ?? ""),
        status: String(obj.status ?? ""),
        tool: obj.tool ?? null,
        artifact_refs: Array.isArray(obj.artifact_refs)
          ? obj.artifact_refs.map(String)
          : [],
        error: obj.error ?? null,
      });
    } catch {
      // 部分写 tail 容错：跳过坏行
    }
  }
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

function deriveStatus(events: JournalEvent[]): Status {
  for (const e of events) {
    if (e.action === "product_close" && e.status === "ok") return "closed";
  }
  return events.length > 0 ? "active" : "unknown";
}

export async function listProducts(companyDir: string): Promise<Product[]> {
  const productsDir = join(companyDir, "products");
  const entries = await safeReadDir(productsDir);
  const products: Product[] = [];
  for (const slug of entries) {
    if (slug.startsWith(".")) continue;
    if (!isSafeSegment(slug)) continue;
    const productDir = join(productsDir, slug);
    try {
      const stat = await fs.stat(productDir);
      if (!stat.isDirectory()) continue;
    } catch {
      continue;
    }
    const charterPath = join(productDir, "charter.md");
    const charterMd = (await safeReadFile(charterPath)) ?? "";
    const { title, tier } = parseCharter(charterMd);
    const events = await readJournal(productDir);
    const currentStage = events.reduce(
      (m, e) => (e.stage != null && e.stage > m ? e.stage : m),
      0,
    );
    const last = events[events.length - 1];
    const lastEventTs = last ? last.ts : null;
    const hasErrors = events.some((e) => e.status && e.status !== "ok");
    const status = deriveStatus(events);
    products.push({
      slug,
      title: title ?? slug,
      tier,
      currentStage,
      lastEventTs,
      status,
      eventCount: events.length,
      hasErrors,
    });
  }
  products.sort((a, b) => a.slug.localeCompare(b.slug));
  return products;
}

export async function getProductDetail(
  companyDir: string,
  slug: string,
): Promise<{ product: Product; charterMarkdown: string } | null> {
  if (!isSafeSegment(slug)) return null;
  const productDir = join(companyDir, "products", slug);
  if (!(await fileExists(productDir))) return null;
  const charterPath = join(productDir, "charter.md");
  const charterMarkdown = (await safeReadFile(charterPath)) ?? "";
  const { title, tier } = parseCharter(charterMarkdown);
  const events = await readJournal(productDir);
  const currentStage = events.reduce(
    (m, e) => (e.stage != null && e.stage > m ? e.stage : m),
    0,
  );
  const last = events[events.length - 1];
  const lastEventTs = last ? last.ts : null;
  const hasErrors = events.some((e) => e.status && e.status !== "ok");
  const status = deriveStatus(events);
  const product: Product = {
    slug,
    title: title ?? slug,
    tier,
    currentStage,
    lastEventTs,
    status,
    eventCount: events.length,
    hasErrors,
  };
  return { product, charterMarkdown };
}

export async function getProductJournal(
  companyDir: string,
  slug: string,
): Promise<JournalEvent[] | null> {
  if (!isSafeSegment(slug)) return null;
  const productDir = join(companyDir, "products", slug);
  if (!(await fileExists(productDir))) return null;
  return readJournal(productDir);
}

function firstH1(markdown: string): string | null {
  for (const line of markdown.split("\n")) {
    const m = line.match(/^#\s+(.+?)\s*$/);
    if (m && m[1]) return m[1].trim();
  }
  return null;
}

export async function listDecisions(companyDir: string): Promise<DecisionSummary[]> {
  const dir = join(companyDir, "decisions");
  const files = await safeReadDir(dir);
  const out: DecisionSummary[] = [];
  for (const filename of files) {
    if (!filename.endsWith(".md")) continue;
    if (filename.startsWith(".")) continue;
    if (!isSafeSegment(filename)) continue;
    const md = (await safeReadFile(join(dir, filename))) ?? "";
    const title = firstH1(md) ?? filename.replace(/\.md$/, "");
    const dateMatch = filename.match(/^(\d{4})(\d{2})(\d{2})-/);
    const date =
      dateMatch && dateMatch[1] && dateMatch[2] && dateMatch[3]
        ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`
        : "";
    out.push({ filename, title, date });
  }
  out.sort((a, b) => b.filename.localeCompare(a.filename));
  return out;
}

export async function getDecision(
  companyDir: string,
  filename: string,
): Promise<{ markdown: string } | null> {
  if (!isSafeSegment(filename)) return null;
  if (!filename.endsWith(".md")) return null;
  const file = join(companyDir, "decisions", filename);
  const md = await safeReadFile(file);
  if (md == null) return null;
  return { markdown: md };
}

export async function getLessons(companyDir: string): Promise<{ markdown: string }> {
  const file = join(companyDir, "lessons", "INDEX.md");
  const md = (await safeReadFile(file)) ?? "";
  return { markdown: md };
}

export async function listProposals(companyDir: string): Promise<ProposalSummary[]> {
  const dir = join(companyDir, "proposals");
  const files = await safeReadDir(dir);
  const out: ProposalSummary[] = [];
  for (const filename of files) {
    if (!filename.endsWith(".md")) continue;
    if (filename.startsWith(".")) continue;
    if (!isSafeSegment(filename)) continue;
    const md = (await safeReadFile(join(dir, filename))) ?? "";
    const title = firstH1(md) ?? filename.replace(/\.md$/, "");
    out.push({ filename, title });
  }
  out.sort((a, b) => a.filename.localeCompare(b.filename));
  return out;
}
