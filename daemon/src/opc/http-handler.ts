/**
 * /api/opc/* 的 HTTP 处理器（无 Express，直接 node:http req/res）。
 *
 * 路由（GET only）：
 *   /api/opc/products
 *   /api/opc/products/:slug
 *   /api/opc/products/:slug/journal
 *   /api/opc/decisions
 *   /api/opc/decisions/:filename
 *   /api/opc/lessons
 *   /api/opc/proposals
 *
 * 全部 JSON。slug / filename 走 `isSafeSegment` 校验，路径穿越尝试一律 400。
 * 找不到资源 → 404；其他异常 → 500。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  getDecision,
  getLessons,
  getProductDetail,
  getProductJournal,
  isSafeSegment,
  listDecisions,
  listProducts,
  listProposals,
  resolveCompanyDir,
  resolveOpcDir,
  validateOpcDir,
} from "./data";

export interface OpcHttpHandler {
  /** 命中本 module 时返回 true（已经写过 res），否则 false（让外层继续路由）。 */
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
}

export function createOpcHttpHandler(): OpcHttpHandler {
  const opcDir = resolveOpcDir();
  const companyDir = resolveCompanyDir();
  if (opcDir) {
    const v = validateOpcDir(opcDir);
    if (!v.ok) {
      // 不挂，只 warn —— 端点会自然 404
      // eslint-disable-next-line no-console
      console.log(
        JSON.stringify({
          level: "warn",
          msg: "opc data dir unhealthy",
          opcDir,
          reason: v.reason,
          ts: new Date().toISOString(),
        }),
      );
    }
  }

  return {
    async handle(req, res) {
      const url = req.url ?? "";
      if (!url.startsWith("/api/opc")) return false;
      if (!companyDir) {
        sendJson(res, 404, { error: "OPC viewer disabled (set OPC_DIR to enable)" });
        return true;
      }
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      // strip query string
      const pathOnly = url.split("?", 1)[0] ?? url;
      try {
        await route(pathOnly, companyDir, res);
      } catch (err) {
        sendJson(res, 500, { error: String(err) });
      }
      return true;
    },
  };
}

async function route(pathOnly: string, companyDir: string, res: ServerResponse) {
  // /api/opc            -> health
  if (pathOnly === "/api/opc" || pathOnly === "/api/opc/") {
    sendJson(res, 200, { ok: true, companyDir });
    return;
  }

  // /api/opc/products
  if (pathOnly === "/api/opc/products") {
    const data = await listProducts(companyDir);
    sendJson(res, 200, data);
    return;
  }

  // /api/opc/products/:slug/journal
  const journalMatch = pathOnly.match(/^\/api\/opc\/products\/([^/]+)\/journal$/);
  if (journalMatch && journalMatch[1] !== undefined) {
    const slug = decodeURIComponent(journalMatch[1]);
    if (!isSafeSegment(slug)) {
      sendJson(res, 400, { error: "invalid slug" });
      return;
    }
    const data = await getProductJournal(companyDir, slug);
    if (!data) {
      sendJson(res, 404, { error: "product not found" });
      return;
    }
    sendJson(res, 200, data);
    return;
  }

  // /api/opc/products/:slug
  const productMatch = pathOnly.match(/^\/api\/opc\/products\/([^/]+)$/);
  if (productMatch && productMatch[1] !== undefined) {
    const slug = decodeURIComponent(productMatch[1]);
    if (!isSafeSegment(slug)) {
      sendJson(res, 400, { error: "invalid slug" });
      return;
    }
    const data = await getProductDetail(companyDir, slug);
    if (!data) {
      sendJson(res, 404, { error: "product not found" });
      return;
    }
    sendJson(res, 200, data);
    return;
  }

  // /api/opc/decisions
  if (pathOnly === "/api/opc/decisions") {
    const data = await listDecisions(companyDir);
    sendJson(res, 200, data);
    return;
  }

  // /api/opc/decisions/:filename
  const decisionMatch = pathOnly.match(/^\/api\/opc\/decisions\/([^/]+)$/);
  if (decisionMatch && decisionMatch[1] !== undefined) {
    const filename = decodeURIComponent(decisionMatch[1]);
    if (!isSafeSegment(filename)) {
      sendJson(res, 400, { error: "invalid filename" });
      return;
    }
    const data = await getDecision(companyDir, filename);
    if (!data) {
      sendJson(res, 404, { error: "decision not found" });
      return;
    }
    sendJson(res, 200, data);
    return;
  }

  // /api/opc/lessons
  if (pathOnly === "/api/opc/lessons") {
    const data = await getLessons(companyDir);
    sendJson(res, 200, data);
    return;
  }

  // /api/opc/proposals
  if (pathOnly === "/api/opc/proposals") {
    const data = await listProposals(companyDir);
    sendJson(res, 200, data);
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text).toString(),
    // 浏览器跨端口 fetch（Vite dev 5173 -> 7777）时需要
    "access-control-allow-origin": "*",
  });
  res.end(text);
}
