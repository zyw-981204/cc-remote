import { useEffect, useState } from "react";
import type { ProposalSummary } from "../../lib/opc/types";
import { opcApi } from "../../lib/opc/api";

export function ProposalsPage() {
  const [items, setItems] = useState<ProposalSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    opcApi
      .proposals()
      .then(setItems)
      .catch((e) => setError(String(e)));
  }, []);

  return (
    <div className="mx-auto max-w-4xl px-4 py-4">
      <header className="mb-4">
        <h1 className="text-xl font-semibold text-zinc-100 md:text-2xl">Proposals</h1>
        <p className="text-sm text-zinc-500">company/proposals/</p>
      </header>
      {error ? <div className="text-red-400 text-sm">Error: {error}</div> : null}
      {!items && !error ? <div className="text-zinc-500 text-sm">Loading…</div> : null}
      {items && items.length === 0 ? (
        <div className="text-zinc-500 text-sm">No proposals yet.</div>
      ) : null}
      {items && items.length > 0 ? (
        <ul className="bg-zinc-950 border border-zinc-800 rounded-lg divide-y divide-zinc-800">
          {items.map((it) => (
            <li key={it.filename} className="px-4 py-3">
              <div className="text-sm text-zinc-200 break-words">{it.title}</div>
              <div className="text-xs text-zinc-500 font-mono break-all">{it.filename}</div>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
