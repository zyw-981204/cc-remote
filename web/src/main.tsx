import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes, Navigate, useParams } from "react-router-dom";
import { App } from "./App";
import { ListPage } from "./pages/List";
import { SessionPage } from "./pages/Session";
import { ApprovePage } from "./pages/Approve";
import { DevicesPage } from "./pages/Devices";
import { AuditPage } from "./pages/AuditPage";
import { HistoryListPage } from "./pages/HistoryList";
import { OpcLayout } from "./pages/opc/OpcLayout";
import { ProductsPage } from "./pages/opc/ProductsPage";
import { ProductDetailPage } from "./pages/opc/ProductDetailPage";
import { DecisionsPage } from "./pages/opc/DecisionsPage";
import { DecisionDetailPage } from "./pages/opc/DecisionDetailPage";
import { LessonsPage } from "./pages/opc/LessonsPage";
import { ProposalsPage } from "./pages/opc/ProposalsPage";
import { useDaemons, useDaemonsStore } from "./lib/daemons";
import "./index.css";

/**
 * 老路由 /s/:sessionId（无 daemonName）兜底 redirect。
 * 读当前 currentDaemon，重定向到 /s/<daemon>/<sessionId>。
 *
 * Race fix: if daemons haven't loaded yet (loading=true), show a loader instead
 * of rendering <SessionPage /> with daemonName=undefined — that would cause
 * flushPending to attach to the wrong (undefined) daemon.
 *
 * After daemons load:
 *   - currentDaemon set  → Navigate to canonical URL
 *   - currentDaemon null (all offline / no daemons) → show error UI
 */
function LegacySessionRedirect() {
  const { sessionId } = useParams<{ sessionId: string }>();
  const currentDaemon = useDaemonsStore((s) => s.currentDaemon);
  const daemons = useDaemonsStore((s) => s.daemons);
  // Kick off daemon fetch (idempotent — App also calls this, but safe to call again).
  const { loading } = useDaemons();

  if (!sessionId) return <Navigate to="/" replace />;

  // Daemons still loading — wait before deciding where to navigate
  if (loading && daemons.length === 0) {
    return (
      <div className="flex items-center justify-center py-20 text-sm text-zinc-500">
        加载 daemon 中…
      </div>
    );
  }

  if (currentDaemon) {
    return <Navigate to={`/s/${currentDaemon}/${sessionId}`} replace />;
  }

  // Daemons loaded but none available / all offline
  return (
    <div className="flex items-center justify-center py-20 text-sm text-zinc-400">
      无可用 daemon，无法路由到会话。
    </div>
  );
}

const qc = new QueryClient({
  defaultOptions: { queries: { staleTime: 5_000, refetchOnWindowFocus: false } },
});

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("#root not found");

createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<App />}>
            <Route index element={<ListPage />} />
            {/* Primary route: /s/:daemonName/:sessionId */}
            <Route path="s/:daemonName/:sessionId" element={<SessionPage />} />
            {/* Legacy fallback: /s/:sessionId → redirect to /s/<currentDaemon>/<sessionId> */}
            <Route path="s/:sessionId" element={<LegacySessionRedirect />} />
            <Route path="approve" element={<ApprovePage />} />
            <Route path="devices" element={<DevicesPage />} />
            <Route path="audit" element={<AuditPage />} />
            <Route path="history" element={<HistoryListPage />} />
            <Route path="opc" element={<OpcLayout />}>
              <Route index element={<ProductsPage />} />
              <Route path="products/:slug" element={<ProductDetailPage />} />
              <Route path="decisions" element={<DecisionsPage />} />
              <Route path="decisions/:filename" element={<DecisionDetailPage />} />
              <Route path="lessons" element={<LessonsPage />} />
              <Route path="proposals" element={<ProposalsPage />} />
            </Route>
          </Route>
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
