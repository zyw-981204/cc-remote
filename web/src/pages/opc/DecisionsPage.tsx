import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { DecisionSummary } from "../../lib/opc/types";
import { opcApi } from "../../lib/opc/api";

export function DecisionsPage() {
  const [items, setItems] = useState<DecisionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    opcApi
      .decisions()
      .then(setItems)
      .catch((e) => setError(String(e)));
  }, []);

  const grouped = useMemo(() => {
    if (!items) return [];
    const map = new Map<string, DecisionSummary[]>();
    for (const it of items) {
      const month = it.date ? it.date.slice(0, 7) : "undated";
      const arr = map.get(month) ?? [];
      arr.push(it);
      map.set(month, arr);
    }
    return Array.from(map.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  }, [items]);

  return (
    <div className="mx-auto max-w-4xl px-4 py-4">
      <header className="mb-4">
        <h1 className="text-xl font-semibold text-zinc-100 md:text-2xl">Decisions</h1>
        <p className="text-sm text-zinc-500">From company/decisions/.</p>
      </header>
      {error ? <div className="text-red-400 text-sm">Error: {error}</div> : null}
      {!items && !error ? <div className="text-zinc-500 text-sm">Loading…</div> : null}
      {items && items.length === 0 ? (
        <div className="text-zinc-500 text-sm">No decisions yet.</div>
      ) : null}
      <div className="space-y-5">
        {grouped.map(([month, list]) => (
          <section key={month}>
            <h2 className="text-xs uppercase tracking-wider text-zinc-500 mb-2">
              {month}
            </h2>
            <ul className="bg-zinc-950 border border-zinc-800 rounded-lg divide-y divide-zinc-800">
              {list.map((it) => (
                <li key={it.filename}>
                  <Link
                    to={`/opc/decisions/${encodeURIComponent(it.filename)}`}
                    className="flex min-h-11 items-center justify-between gap-3 px-4 py-3 hover:bg-zinc-900"
                  >
                    <div className="min-w-0">
                      <div className="text-sm text-zinc-200 truncate">{it.title}</div>
                      <div className="text-xs text-zinc-500 font-mono truncate">
                        {it.filename}
                      </div>
                    </div>
                    <div className="text-xs text-zinc-500 tabular-nums shrink-0">
                      {it.date || "—"}
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
