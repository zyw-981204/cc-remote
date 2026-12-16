import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import { opcApi } from "../../lib/opc/api";

export function LessonsPage() {
  const [markdown, setMarkdown] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    opcApi
      .lessons()
      .then((d) => setMarkdown(d.markdown))
      .catch((e) => setError(String(e)));
  }, []);

  return (
    <div className="mx-auto max-w-4xl px-4 py-4">
      <header className="mb-4">
        <h1 className="text-xl font-semibold text-zinc-100 md:text-2xl">Lessons</h1>
        <p className="text-sm text-zinc-500">company/lessons/INDEX.md</p>
      </header>
      {error ? <div className="text-red-400 text-sm">Error: {error}</div> : null}
      {markdown == null && !error ? (
        <div className="text-zinc-500 text-sm">Loading…</div>
      ) : null}
      {markdown != null ? (
        markdown.trim() === "" ? (
          <div className="text-zinc-500 text-sm">No lessons yet.</div>
        ) : (
          <article className="bg-zinc-950 border border-zinc-800 rounded-lg p-4 md:p-5 opc-md text-zinc-300 md:max-w-3xl overflow-x-auto">
            <ReactMarkdown>{markdown}</ReactMarkdown>
          </article>
        )
      ) : null}
    </div>
  );
}
