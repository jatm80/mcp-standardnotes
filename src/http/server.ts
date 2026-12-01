import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { logger } from "../security/logger.js";
import type { Policy } from "../security/policy.js";
import { buildMcpServer } from "../server.js";
import type { SnClient } from "../sn/client.js";
import { ReloginRequiredError } from "../sn/errors.js";
import type { AddressInfo } from "node:net";
import type { HttpConfig } from "./config.js";
import { RateLimiter } from "./rateLimit.js";
import { allowedTools } from "./scopes.js";
import { authenticate, type TokenEntry } from "./tokens.js";

export interface HttpServerDeps {
  config: HttpConfig;
  policy: Policy;
  tokens: readonly TokenEntry[];
  /** The shared client, or undefined until its initial sync has finished. */
  getClient: () => SnClient | undefined;
  /** True when startup stopped because the stored session needs a re-login. */
  reloginRequired?: () => boolean;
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

class BodyTooLarge extends Error {}

/** Reads the body, failing as soon as it exceeds `limit` bytes rather than
 * after buffering it all. */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        req.off("data", onData);
        req.off("end", onEnd);
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => resolve(Buffer.concat(chunks));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", reject);
  });
}

/** Answers 413 and drops the connection: the rest of the body is never read. */
function rejectTooLarge(res: ServerResponse): void {
  const payload = JSON.stringify({ error: "request body too large" });
  res.writeHead(413, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    Connection: "close",
  });
  res.end(payload, () => res.socket?.destroy());
}

function isJson(contentType: string | undefined): boolean {
  const media = contentType?.split(";")[0]?.trim().toLowerCase();
  return media === "application/json";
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

/** One line per /mcp request. Only identifiers, never arguments or results. */
interface AuditRecord {
  tokenId?: string;
  method?: string;
  tool?: string;
  outcome?: string;
}

const SAFE_NAME = /^[A-Za-z0-9_/.:-]{1,64}$/;

/** Client-supplied names are logged only when they look like identifiers, so
 * a request cannot smuggle arbitrary text into the audit log. */
function safeName(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  return SAFE_NAME.test(v) ? v : "[invalid]";
}

function describeRpc(body: unknown, audit: AuditRecord): void {
  if (Array.isArray(body)) {
    audit.method = "batch";
    return;
  }
  if (typeof body !== "object" || body === null) return;
  const { method, params } = body as { method?: unknown; params?: unknown };
  audit.method = safeName(method);
  if (method === "tools/call" && typeof params === "object" && params !== null) {
    audit.tool = safeName((params as { name?: unknown }).name);
    // Overwritten by the handler wrapper; a call rejected before reaching it
    // (unknown tool, invalid arguments) stays an error.
    audit.outcome = "error";
  }
}

function outcomeFor(status: number): string {
  if (status < 400) return "ok";
  const named: Record<number, string> = {
    400: "bad_request",
    401: "unauthorized",
    403: "forbidden",
    405: "method_not_allowed",
    413: "too_large",
    415: "unsupported_media_type",
    429: "rate_limited",
    503: "unavailable",
  };
  return named[status] ?? (status < 500 ? "rejected" : "error");
}

type Readiness = "ready" | "starting" | "relogin_required";

// Liveness stays green when this is not "ready": restarting cannot fix an
// expired session.
function readiness(deps: HttpServerDeps): Readiness {
  const client = deps.getClient();
  if (deps.reloginRequired?.() || client?.needsRelogin()) return "relogin_required";
  return client ? "ready" : "starting";
}

export function createHttpServer(deps: HttpServerDeps): Server {
  const { config } = deps;
  const limiter = new RateLimiter(config.rateLimitPerMin);
  let inFlight = 0;
  const defaultHosts = (): string[] => {
    const { port } = server.address() as AddressInfo;
    return [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`];
  };

  const server = createServer(
    {
      // Bound slow-loris style clients. requestTimeout covers receiving the
      // request (up to a 12 MiB body), not the tool's run time.
      headersTimeout: 15_000,
      requestTimeout: 60_000,
      keepAliveTimeout: 5_000,
    },
    (req: IncomingMessage, res: ServerResponse) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      const path = (req.url ?? "/").split("?")[0];
      if (path === "/healthz") {
        sendJson(res, 200, { status: "ok" });
        return;
      }
      if (path === "/readyz") {
        const status = readiness(deps);
        sendJson(res, status === "ready" ? 200 : 503, { status });
        return;
      }
      if (path !== "/mcp") {
        sendJson(res, 404, { error: "not found" });
        return;
      }

      const started = performance.now();
      const audit: AuditRecord = {};
      res.on("close", () => {
        const record: Record<string, unknown> = {};
        if (audit.tokenId) record.tokenId = audit.tokenId;
        if (audit.method) record.method = audit.method;
        if (audit.tool) record.tool = audit.tool;
        record.status = res.statusCode;
        record.outcome =
          res.statusCode < 400 && audit.outcome ? audit.outcome : outcomeFor(res.statusCode);
        record.latencyMs = Math.round(performance.now() - started);
        logger.info("mcp request", record);
      });
      handleMcp(req, res, audit).catch((e: unknown) => {
        logger.error("MCP request failed", {
          message: e instanceof Error ? e.message : String(e),
        });
        if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
        else res.destroy();
      });
    },
  );

  async function handleMcp(
    req: IncomingMessage,
    res: ServerResponse,
    audit: AuditRecord,
  ): Promise<void> {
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
    audit.tokenId = entry.id;

    if (inFlight >= config.maxConcurrent) {
      sendJson(res, 503, { error: "server busy" }, { "Retry-After": "1" });
      return;
    }
    // The slot is freed only once the response has closed AND no tool work is
    // still running: tool handlers are not cancellable, so a client
    // disconnect must not let a second request overlap a running sync or
    // token refresh on the shared SnClient.
    inFlight++;
    let closed = false;
    let released = false;
    let running = 0;
    const maybeRelease = (): void => {
      if (!released && closed && running === 0) {
        released = true;
        inFlight--;
      }
    };
    res.on("close", () => {
      closed = true;
      maybeRelease();
    });
    const run = async <R>(work: () => Promise<R>): Promise<R> => {
      if (released) throw new Error("request closed before the tool started");
      running++;
      try {
        return await work();
      } finally {
        running--;
        maybeRelease();
      }
    };
    const wait = limiter.take(entry.id);
    if (wait > 0) {
      sendJson(res, 429, { error: "rate limited" }, { "Retry-After": String(wait) });
      return;
    }
    const allowed = allowedTools(entry.scopes, deps.policy);
    if (allowed.size === 0) {
      // An McpServer with no tools answers tools/list with "Method not
      // found"; say what is actually wrong instead.
      sendJson(res, 403, {
        error: "no tools permitted for this token under the server policy",
      });
      return;
    }
    const client = deps.getClient();
    if (!client) {
      if (deps.reloginRequired?.()) sendJson(res, 503, { error: "relogin required" });
      else sendJson(res, 503, { error: "starting" }, { "Retry-After": "5" });
      return;
    }
    if (!isJson(req.headers["content-type"])) {
      sendJson(res, 415, { error: "Content-Type must be application/json" });
      return;
    }
    let raw: Buffer;
    try {
      raw = await readBody(req, config.maxBodyBytes);
    } catch (e) {
      if (e instanceof BodyTooLarge) rejectTooLarge(res);
      else res.destroy();
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error" },
        id: null,
      });
      return;
    }
    describeRpc(body, audit);
    if (Array.isArray(body)) {
      // The SDK dispatches batch entries concurrently under this request's
      // single concurrency slot, and the audit log could not name each tool.
      // Batching is also gone from current MCP protocol revisions.
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32600, message: "Batch requests are not supported" },
        id: null,
      });
      return;
    }

    // Stateless: a fresh McpServer + transport per request, sharing the one
    // SnClient. The server only knows the tools this token may use.
    const mcp = buildMcpServer(client, deps.policy, {
      allowed,
      onOutcome: (_tool, outcome) => {
        audit.outcome = outcome;
      },
      run,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  return server;
}

function isLoopback(host: string): boolean {
  const h = host.toLowerCase();
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

export interface StartHttpOptions {
  config: HttpConfig;
  policy: Policy;
  tokens: readonly TokenEntry[];
  /** Resumes the SN session and runs the initial sync. */
  connect: () => Promise<SnClient>;
}

/**
 * Listens first so /healthz answers while the initial sync runs; /readyz and
 * /mcp turn on once `connect` resolves. If the stored session needs a
 * re-login, the server stays up but never ready (exiting would make the
 * orchestrator restart it and retry SN auth in a loop) and `ready` resolves.
 * On any other failure `ready` rejects and the server is closed.
 */
export async function startHttpServer(opts: StartHttpOptions): Promise<{
  server: Server;
  port: number;
  ready: Promise<void>;
}> {
  const { config, policy, tokens } = opts;
  let client: SnClient | undefined;
  let relogin = false;
  const server = createHttpServer({
    config,
    policy,
    tokens,
    getClient: () => client,
    reloginRequired: () => relogin,
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  if (!isLoopback(config.host)) {
    logger.warn(
      `HTTP transport bound to non-loopback address ${config.host}:${port}. ` +
        "This process does not speak TLS: terminate TLS upstream (Ingress, " +
        "mesh or reverse proxy) and restrict who can reach this port.",
    );
  }
  logger.info("MCP StandardNotes listening (Streamable HTTP, stateless)", {
    host: config.host,
    port,
    clients: tokens.length,
    readOnly: policy.readOnly,
    allowPermanentDelete: policy.allowPermanentDelete,
    allowTagDelete: policy.allowTagDelete,
    hideProtected: policy.hideProtected,
  });
  const ready = opts.connect().then(
    (c) => {
      client = c;
      logger.info("MCP StandardNotes ready on HTTP");
    },
    async (e: unknown) => {
      if (e instanceof ReloginRequiredError) {
        relogin = true;
        logger.error(
          "Startup stopped: re-login required. Serving /healthz only " +
            "(/readyz 503) until `mcp-standardnotes-login` is run and the server restarted.",
        );
        return;
      }
      await new Promise<void>((r) => server.close(() => r()));
      throw e;
    },
  );
  return { server, port, ready };
}
