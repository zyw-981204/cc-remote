/**
 * 扫描白名单根目录，返回潜在的"项目目录"列表。
 *
 * 规则：
 *   - 深度 2（即 root/<a> 和 root/<a>/<b>），覆盖 monorepo / nested 工作区
 *   - 跳过隐藏目录（.git / .cache / .next 等）和噪音目录（node_modules / dist / build / .turbo / .venv 等）
 *   - 检测 kind：git / npm / cargo / python / xcode，纯文件夹也保留（kind 为空）
 *   - 返回扁平列表，最多 500 条避免爆炸
 */
import { readdirSync, statSync, existsSync } from "node:fs";
import { join, basename, sep } from "node:path";

const NOISE_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".cache",
  ".turbo",
  ".vercel",
  ".venv",
  "venv",
  ".pnpm-store",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ipynb_checkpoints",
  "target",
  ".gradle",
  ".idea",
  ".vscode",
  ".DS_Store",
  "coverage",
  ".next",
  ".nuxt",
  ".astro",
  "Pods",
  "DerivedData",
]);

const KIND_MARKERS: Array<{ file: string; kind: string }> = [
  { file: ".git", kind: "git" },
  { file: "package.json", kind: "npm" },
  { file: "pnpm-workspace.yaml", kind: "monorepo" },
  { file: "Cargo.toml", kind: "cargo" },
  { file: "pyproject.toml", kind: "python" },
  { file: "requirements.txt", kind: "python" },
  { file: "go.mod", kind: "go" },
  { file: "Project.swift", kind: "swift" },
  { file: "Package.swift", kind: "swift" },
];

export interface DirEntry {
  path: string;
  label: string; // 相对 root 的展示串，如 "projects/cc-remote" 或 "work/my-app"
  root: string; // 所属白名单根
  kind?: string[]; // git / npm / cargo / ...
}

const MAX_RESULTS = 500;
const MAX_DEPTH = 2;

export function scanDirs(allowedDirs: string[]): DirEntry[] {
  const results: DirEntry[] = [];

  for (const root of allowedDirs) {
    if (!existsSync(root)) continue;
    let st;
    try {
      st = statSync(root);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    walk(root, root, 1, results);
    if (results.length >= MAX_RESULTS) break;
  }

  // 排序：有 kind 的优先（git > 其他），其次按 label 字母序
  results.sort((a, b) => {
    const aHasKind = (a.kind?.length ?? 0) > 0 ? 1 : 0;
    const bHasKind = (b.kind?.length ?? 0) > 0 ? 1 : 0;
    if (aHasKind !== bHasKind) return bHasKind - aHasKind;
    return a.label.localeCompare(b.label);
  });

  return results.slice(0, MAX_RESULTS);
}

function walk(
  root: string,
  current: string,
  depth: number,
  out: DirEntry[],
): void {
  if (out.length >= MAX_RESULTS) return;
  if (depth > MAX_DEPTH) return;

  let entries: string[];
  try {
    entries = readdirSync(current);
  } catch {
    return;
  }

  for (const name of entries) {
    if (out.length >= MAX_RESULTS) break;
    if (name.startsWith(".") && name !== ".github") continue;
    if (NOISE_DIRS.has(name)) continue;

    const abs = join(current, name);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;

    const kind = detectKind(abs);
    const label = relativeTo(root, abs);

    out.push({
      path: abs,
      label,
      root,
      kind: kind.length > 0 ? kind : undefined,
    });

    // 只对"看起来不是项目根"的目录继续递归——节省扫描时间
    // （git/cargo/npm 根通常不需要进去看 sub-projects，除非是 monorepo）
    if (kind.includes("monorepo") || (kind.length === 0 && depth < MAX_DEPTH)) {
      walk(root, abs, depth + 1, out);
    }
  }
}

function detectKind(dir: string): string[] {
  const found: string[] = [];
  for (const marker of KIND_MARKERS) {
    if (existsSync(join(dir, marker.file))) {
      found.push(marker.kind);
    }
  }
  return Array.from(new Set(found));
}

function relativeTo(root: string, abs: string): string {
  if (abs === root) return basename(root);
  const rootBase = basename(root);
  const sub = abs.substring(root.length).replace(/^[/\\]/, "");
  return rootBase + sep + sub;
}
