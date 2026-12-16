import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import type { JournalEvent, Product } from "../../lib/opc/types";
import { opcApi, relativeTime } from "../../lib/opc/api";
import { StageBar } from "../../components/opc/StageBar";
import { JournalTimeline } from "../../components/opc/JournalTimeline";

export function ProductDetailPage() {
  const { slug } = useParams<{ slug: string }>();
  const [product, setProduct] = useState<Product | null>(null);
  const [charter, setCharter] = useState<string>("");
  const [events, setEvents] = useState<JournalEvent[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!slug) return;
    let cancelled = false;
    Promise.all([opcApi.product(slug), opcApi.journal(slug)])
      .then(([d, ev]) => {
        if (cancelled) return;
        setProduct(d.product);
        setCharter(d.charterMarkdown);
        setEvents([...ev].sort((a, b) => b.seq - a.seq));
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, [slug]);

  if (error)
    return (
      <div className="mx-auto max-w-5xl px-4 py-4">
        <Crumbs slug={slug} />
        <div className="text-red-400 text-sm">Error: {error}</div>
      </div>
    );
  if (!product)
    return (
      <div className="mx-auto max-w-5xl px-4 py-4 text-sm text-zinc-500">Loading…</div>
    );

  return (
    <div className="mx-auto max-w-6xl px-4 py-4">
      <Crumbs slug={slug} />
      <header className="mb-4">
        <div className="flex items-baseline gap-2 md:gap-3 flex-wrap">
          <h1 className="text-xl md:text-2xl font-semibold font-mono text-zinc-100 break-all">
            {product.slug}
          </h1>
          <span className="text-sm md:text-base text-zinc-400">{product.title}</span>
          <span className="ml-auto text-xs text-zinc-500">
            {product.eventCount} events · last {relativeTime(product.lastEventTs)}
          </span>
        </div>
        <div className="mt-3 flex items-center gap-2 md:gap-3 text-xs flex-wrap">
          <span className="px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 uppercase tracking-wide">
            tier {product.tier}
          </span>
          <span className="px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 uppercase tracking-wide">
            status {product.status}
          </span>
          <div className="w-full md:flex-1 md:max-w-xs">
            <StageBar current={product.currentStage} />
          </div>
        </div>
      </header>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="bg-zinc-950 border border-zinc-800 rounded-lg p-4 min-w-0">
          <h2 className="text-sm uppercase tracking-wide text-zinc-500 mb-2">
            Charter
          </h2>
          {charter ? (
            <div className="opc-md text-zinc-300">
              <ReactMarkdown>{charter}</ReactMarkdown>
            </div>
          ) : (
            <div className="text-sm text-zinc-500">No charter.md.</div>
          )}
        </section>
        <section className="min-w-0">
          <h2 className="text-sm uppercase tracking-wide text-zinc-500 mb-2">
            Journal (newest first)
          </h2>
          <JournalTimeline events={events} />
        </section>
      </div>
    </div>
  );
}

function Crumbs({ slug }: { slug?: string }) {
  return (
    <nav className="text-xs text-zinc-500 mb-3">
      <Link to="/opc" className="hover:underline">
        Products
      </Link>
      <span className="mx-1">/</span>
      <span className="font-mono text-zinc-400">{slug ?? ""}</span>
    </nav>
  );
}
