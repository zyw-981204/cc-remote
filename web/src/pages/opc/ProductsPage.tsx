import { useEffect, useState } from "react";
import type { Product } from "../../lib/opc/types";
import { opcApi } from "../../lib/opc/api";
import { ProductCard } from "../../components/opc/ProductCard";

export function ProductsPage() {
  const [products, setProducts] = useState<Product[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    opcApi
      .products()
      .then(setProducts)
      .catch((e) => setError(String(e)));
  }, []);

  return (
    <div className="mx-auto max-w-5xl px-4 py-4">
      <header className="mb-4">
        <h1 className="text-xl font-semibold text-zinc-100 md:text-2xl">Products</h1>
        <p className="text-sm text-zinc-500">
          Charter + journal state for each product slug.
        </p>
      </header>
      {error ? <div className="text-red-400 text-sm">Error: {error}</div> : null}
      {!products && !error ? (
        <div className="text-zinc-500 text-sm">Loading…</div>
      ) : null}
      {products && products.length === 0 ? (
        <div className="text-zinc-500 text-sm">No products yet.</div>
      ) : null}
      {products && products.length > 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {products.map((p) => (
            <ProductCard key={p.slug} product={p} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
