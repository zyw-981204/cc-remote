import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import { opcApi } from "../../lib/opc/api";

export function DecisionDetailPage() {
  const { filename } = useParams<{ filename: string }>();
  const [markdown, setMarkdown] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!filename) return;
    opcApi
      .decision(filename)
      .then((d) => setMarkdown(d.markdown))
      .catch((e) => setError(String(e)));
  }, [filename]);

  return (
    <div className="mx-auto max-w-4xl px-4 py-4">
      <nav className="text-xs text-zinc-500 mb-3">
        <Link to="/opc/decisions" className="hover:underline">
          Decisions
        </Link>
        <span className="mx-1">/</span>
        <span className="font-mono text-zinc-400">{filename ?? ""}</span>
      </nav>
      {error ? <div className="text-red-400 text-sm">Error: {error}</div> : null}
      {markdown == null && !error ? (
        <div className="text-zinc-500 text-sm">Loading…</div>
      ) : null}
      {markdown != null ? (
        <article className="bg-zinc-950 border border-zinc-800 rounded-lg p-4 md:p-5 opc-md text-zinc-300 md:max-w-3xl overflow-x-auto">
          <ReactMarkdown>{markdown}</ReactMarkdown>
        </article>
      ) : null}
    </div>
  );
}
