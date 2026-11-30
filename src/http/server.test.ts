import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

// Keep the keychain (native keytar) out of this test: server.ts imports the
// real client module.
vi.mock("../sn/client.js", () => ({ createClientFromSession: vi.fn() }));

import { loadPolicy } from "../security/policy.js";
import type { SnClient } from "../sn/client.js";
import type { HttpConfig } from "./config.js";
import { createHttpServer, type HttpServerDeps } from "./server.js";
import { generateToken, parseTokens } from "./tokens.js";

// Test clients talk to 127.0.0.1 directly, never through the sandbox proxy.
process.env.NO_PROXY = "127.0.0.1,localhost";
process.env.no_proxy = "127.0.0.1,localhost";

const servers: Array<ReturnType<typeof createHttpServer>> = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((r) => {
          s.closeAllConnections();
          s.close(() => r());
        }),
    ),
  );
});

interface Started {
  port: number;
  url: string;
}

async function start(over: Partial<HttpServerDeps> = {}): Promise<Started> {
  const config: HttpConfig = {
    host: "127.0.0.1",
    port: 0,
    tokensFile: "/unused",
    allowedOrigins: [],
    maxBodyBytes: 12 * 1024 * 1024,
    rateLimitPerMin: 1000,
    maxConcurrent: 16,
    ...over.config,
  };
  const server = createHttpServer({
    config,
    policy: loadPolicy({}),
    tokens: parseTokens([
      { id: "unused", sha256: generateToken().sha256, scopes: ["sync"] },
    ]),
    getClient: () => ({}) as SnClient,
    ...over,
    config,
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { port, url: `http://127.0.0.1:${port}` };
}

interface Res {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function send(
  s: Started,
  opts: {
    method?: string;
    path?: string;
    headers?: Record<string, string | number>;
    body?: string | Buffer;
  } = {},
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: s.port,
        method: opts.method ?? "GET",
        path: opts.path ?? "/",
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

describe("health endpoints", () => {
  it("/healthz answers 200 with tiny JSON and safe headers", async () => {
    const s = await start();
    const res = await send(s, { path: "/healthz" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: "ok" });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("routing", () => {
  it("answers 404 for any other path", async () => {
    const s = await start();
    for (const path of ["/", "/mcp/x", "/healthz/", "/admin"]) {
      const res = await send(s, { path });
      expect(res.status, path).toBe(404);
      expect(res.headers["cache-control"]).toBe("no-store");
    }
  });
});

describe("/readyz", () => {
  it("is 503 until the client has finished its initial sync, then 200", async () => {
    const holder: { client?: SnClient } = {};
    const s = await start({ getClient: () => holder.client });
    const before = await send(s, { path: "/readyz" });
    expect(before.status).toBe(503);
    expect(JSON.parse(before.body)).toEqual({ status: "starting" });
    holder.client = {} as SnClient;
    const after = await send(s, { path: "/readyz" });
    expect(after.status).toBe(200);
    expect(JSON.parse(after.body)).toEqual({ status: "ready" });
  });
});

describe("/mcp methods", () => {
  it.each(["GET", "DELETE", "PUT"])("answers 405 to %s with Allow: POST", async (method) => {
    const s = await start();
    const res = await send(s, { method, path: "/mcp" });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("POST");
  });
});

describe("Host / Origin validation", () => {
  const post = (s: Started, headers: Record<string, string>) =>
    send(s, {
      method: "POST",
      path: "/mcp",
      headers: { "Content-Type": "application/json", ...headers },
      body: "{}",
    });

  it("rejects a Host outside the default loopback allowlist with 403", async () => {
    const s = await start();
    expect((await post(s, { Host: "evil.example" })).status).toBe(403);
    expect((await post(s, { Host: `evil.example:${s.port}` })).status).toBe(403);
    expect((await post(s, { Host: "localhost:1" })).status).toBe(403);
  });

  it("lets loopback Host values at the bound port through to auth", async () => {
    const s = await start();
    for (const host of [`localhost:${s.port}`, `127.0.0.1:${s.port}`, `LOCALHOST:${s.port}`]) {
      expect((await post(s, { Host: host })).status, host).toBe(401);
    }
  });

  it("uses MCP_ALLOWED_HOSTS when set; a port-less entry matches any port", async () => {
    const s = await start({
      config: { allowedHosts: ["notes.example.com", "svc.ns:8080"] } as HttpConfig,
    });
    expect((await post(s, { Host: "notes.example.com" })).status).toBe(401);
    expect((await post(s, { Host: "notes.example.com:443" })).status).toBe(401);
    expect((await post(s, { Host: "svc.ns:8080" })).status).toBe(401);
    expect((await post(s, { Host: "svc.ns:9090" })).status).toBe(403);
    expect((await post(s, { Host: `127.0.0.1:${s.port}` })).status).toBe(403);
  });

  it("allows requests without Origin but rejects any Origin not allowlisted", async () => {
    const s = await start();
    const host = `127.0.0.1:${s.port}`;
    expect((await post(s, { Host: host })).status).toBe(401);
    const res = await post(s, { Host: host, Origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect((await post(s, { Host: host, Origin: "null" })).status).toBe(403);
  });

  it("accepts an allowlisted Origin (case-insensitive)", async () => {
    const s = await start({
      config: { allowedOrigins: ["https://n8n.example.com"] } as HttpConfig,
    });
    const host = `127.0.0.1:${s.port}`;
    expect((await post(s, { Host: host, Origin: "https://N8N.example.com" })).status).toBe(401);
    expect((await post(s, { Host: host, Origin: "https://n8n.example.com:8443" })).status).toBe(403);
  });

  it("does not apply the Host check to health probes", async () => {
    const s = await start();
    const res = await send(s, { path: "/healthz", headers: { Host: "10.0.0.7:8080" } });
    expect(res.status).toBe(200);
  });
});
