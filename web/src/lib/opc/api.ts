/**
 * /api/opc/* fetch wrapper。
 *
 * 默认 same-origin（prod 下浏览器走 daemon 7777 静态 + API 同 origin）；
 * dev 下 Vite 5173 -> /api 用 vite.config.ts 的 proxy 转到 7777。
 */
import type {
  DecisionSummary,
  JournalEvent,
  Product,
  ProposalSummary,
} from "./types";

async function jget<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}: ${text || url}`);
  }
  return (await res.json()) as T;
}

export const opcApi = {
  products: () => jget<Product[]>("/api/opc/products"),
  product: (slug: string) =>
    jget<{ product: Product; charterMarkdown: string }>(
      `/api/opc/products/${encodeURIComponent(slug)}`,
    ),
  journal: (slug: string) =>
    jget<JournalEvent[]>(`/api/opc/products/${encodeURIComponent(slug)}/journal`),
  decisions: () => jget<DecisionSummary[]>("/api/opc/decisions"),
  decision: (filename: string) =>
    jget<{ markdown: string }>(`/api/opc/decisions/${encodeURIComponent(filename)}`),
  lessons: () => jget<{ markdown: string }>("/api/opc/lessons"),
  proposals: () => jget<ProposalSummary[]>("/api/opc/proposals"),
};

export function relativeTime(iso: string | null): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const diffSec = Math.floor((Date.now() - t) / 1000);
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)}d ago`;
  return new Date(t).toISOString().slice(0, 10);
}

export function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(11, 19);
}
