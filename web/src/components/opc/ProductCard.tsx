import { Link } from "react-router-dom";
import type { Product } from "../../lib/opc/types";
import { relativeTime } from "../../lib/opc/api";
import { StageBar } from "./StageBar";

interface Props {
  product: Product;
}

function tierClass(tier: string): string {
  switch (tier) {
    case "tiny":
      return "bg-emerald-900/60 text-emerald-300";
    case "standard":
      return "bg-sky-900/60 text-sky-300";
    case "full":
      return "bg-violet-900/60 text-violet-300";
    default:
      return "bg-zinc-800 text-zinc-400";
  }
}

export function ProductCard({ product }: Props) {
  return (
    <Link
      to={`/opc/products/${product.slug}`}
      className="block bg-zinc-950 border border-zinc-800 rounded-lg p-4 hover:border-zinc-600 transition-colors"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-mono font-semibold text-base text-zinc-100 truncate">
            {product.slug}
          </div>
          <div className="text-sm text-zinc-500 mt-0.5 truncate">{product.title}</div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {product.hasErrors ? (
            <span
              className="w-2.5 h-2.5 rounded-full bg-red-500"
              title="has non-ok events"
            />
          ) : product.eventCount === 0 ? (
            <span
              className="w-2.5 h-2.5 rounded-full bg-zinc-600"
              title="no events"
            />
          ) : (
            <span
              className="w-2.5 h-2.5 rounded-full bg-emerald-500"
              title="ok"
            />
          )}
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] uppercase tracking-wide font-medium ${tierClass(product.tier)}`}
          >
            {product.tier}
          </span>
        </div>
      </div>
      <div className="mt-4">
        <StageBar current={product.currentStage} />
      </div>
      <div className="mt-3 flex items-center justify-between text-xs text-zinc-500">
        <span>{product.eventCount} events</span>
        <span>{relativeTime(product.lastEventTs)}</span>
      </div>
    </Link>
  );
}
