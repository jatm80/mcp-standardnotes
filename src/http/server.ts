import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Policy } from "../security/policy.js";
import type { SnClient } from "../sn/client.js";
import type { AddressInfo } from "node:net";
import type { HttpConfig } from "./config.js";
import { authenticate, type TokenEntry } from "./tokens.js";

export interface HttpServerDeps {
  config: HttpConfig;
  policy: Policy;
  tokens: readonly TokenEntry[];
  /** The shared client, or undefined until its initial sync has finished. */
  getClient: () => SnClient | undefined;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function hostAllowed(
  host: string | undefined,
  allowed: readonly string[],
): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  const name = h.replace(/:\d+$/, "");
  // An entry without a port matches that name on any port (e.g. behind an
  // Ingress where Host carries no port or the public one).
  return allowed.some((a) => a === h || (!/:\d+$/.test(a) && a === name));
}

export function createHttpServer(deps: HttpServerDeps): Server {
  const { config } = deps;
  const defaultHosts = (): string[] => {
    const { port } = server.address() as AddressInfo;
    return [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`];
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/healthz") {
      sendJson(res, 200, { status: "ok" });
      return;
    }
    if (path === "/readyz") {
      if (deps.getClient()) sendJson(res, 200, { status: "ready" });
      else sendJson(res, 503, { status: "starting" });
      return;
    }
    if (path !== "/mcp") {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    if (req.method !== "POST") {
      // Stateless mode: no SSE stream (GET) and no session to end (DELETE).
      sendJson(res, 405, { error: "method not allowed" }, { Allow: "POST" });
      return;
    }
    // DNS-rebinding protection. The SDK's allowedHosts/allowedOrigins options
    // are deprecated in favour of doing this in front of the transport.
    if (!hostAllowed(req.headers.host, config.allowedHosts ?? defaultHosts())) {
      sendJson(res, 403, { error: "forbidden host" });
      return;
    }
    // Non-browser clients send no Origin; a browser always does, and must be
    // explicitly allowlisted.
    const origin = req.headers.origin;
    if (origin !== undefined && !config.allowedOrigins.includes(origin.toLowerCase())) {
      sendJson(res, 403, { error: "forbidden origin" });
      return;
    }
    const entry = authenticate(deps.tokens, req.headers.authorization);
    if (!entry) {
      sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
      return;
    }
  });
  return server;
}
