import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

// Keep the keychain (native keytar) out of this test: server.ts imports the
// real client module.
vi.mock("../sn/client.js", () => ({ createClientFromSession: vi.fn() }));

import { loadPolicy } from "../security/policy.js";
import { ReloginRequiredError } from "../sn/errors.js";
import type { SnClient } from "../sn/client.js";
import type { HttpConfig } from "./config.js";
import {
  createHttpServer,
  startHttpServer,
  type HttpServerDeps,
} from "./server.js";
import type { Scope } from "./scopes.js";
import { generateToken, parseTokens, type TokenEntry } from "./tokens.js";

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
    holder.client = { needsRelogin: () => false } as SnClient;
    const after = await send(s, { path: "/readyz" });
    expect(after.status).toBe(200);
    expect(JSON.parse(after.body)).toEqual({ status: "ready" });
  });

  it("is 503 once the SN session needs a re-login", async () => {
    let expired = false;
    const client = { needsRelogin: () => expired } as SnClient;
    const s = await start({ getClient: () => client });
    expect((await send(s, { path: "/readyz" })).status).toBe(200);
    expired = true;
    const res = await send(s, { path: "/readyz" });
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ status: "relogin_required" });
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

const NOTE_UUID = "0b7c6a8e-1d2f-4c3b-9a8e-7f6d5c4b3a21";

/** Mints one token per scope set and returns the tokens-file entries. */
function mint(scopeSets: Record<string, Scope[]>): {
  tokens: TokenEntry[];
  bearer: Record<string, string>;
} {
  const bearer: Record<string, string> = {};
  const raw = Object.entries(scopeSets).map(([id, scopes]) => {
    const t = generateToken();
    bearer[id] = t.token;
    return { id, sha256: t.sha256, scopes };
  });
  return { tokens: parseTokens(raw), bearer };
}

function fakeSn(): SnClient {
  return {
    getNote: vi.fn().mockResolvedValue({
      uuid: NOTE_UUID,
      title: "t",
      text: "body",
      protected: false,
      locked: false,
    }),
    listNotes: vi.fn().mockResolvedValue([]),
    createNote: vi.fn().mockResolvedValue(NOTE_UUID),
    deleteNote: vi.fn().mockResolvedValue(undefined),
    sync: vi.fn().mockResolvedValue({ notes: 0, tags: 0 }),
  } as unknown as SnClient;
}

async function connectMcp(s: Started, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${s.url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

describe("authentication", () => {
  const { tokens, bearer } = mint({ reader: ["notes:read"] });
  const initBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "raw", version: "0" },
    },
  });

  it.each([
    ["missing", undefined],
    ["malformed", "Token abc"],
    ["short", "Bearer abc"],
    ["wrong", `Bearer ${generateToken().token}`],
  ])("rejects a %s token with 401 + WWW-Authenticate", async (_label, auth) => {
    const s = await start({ tokens });
    const res = await send(s, {
      method: "POST",
      path: "/mcp",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: `127.0.0.1:${s.port}`,
        ...(auth ? { Authorization: auth } : {}),
      },
      body: initBody,
    });
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toBe("Bearer");
  });

  it("serves MCP to a valid token over Streamable HTTP", async () => {
    const sn = fakeSn();
    const s = await start({ tokens, getClient: () => sn });
    const client = await connectMcp(s, bearer.reader as string);
    const res = await client.callTool({
      name: "notes_get",
      arguments: { uuid: NOTE_UUID },
    });
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(JSON.stringify(res.content)).toContain(NOTE_UUID);
    expect(sn.getNote).toHaveBeenCalledWith(NOTE_UUID);
  });
});

describe("tool authorisation per scope", () => {
  const SCOPE_SETS: Record<string, Scope[]> = {
    notesRead: ["notes:read"],
    notesWrite: ["notes:write"],
    notesDelete: ["notes:delete"],
    notesPurge: ["notes:purge"],
    tagsRead: ["tags:read"],
    tagsWrite: ["tags:write"],
    tagsDelete: ["tags:delete"],
    syncOnly: ["sync"],
    trashAndPurge: ["notes:delete", "notes:purge"],
  };
  const { tokens, bearer } = mint(SCOPE_SETS);

  async function list(id: string, env: Record<string, string> = {}) {
    const s = await start({ tokens, policy: loadPolicy(env), getClient: fakeSn });
    const client = await connectMcp(s, bearer[id] as string);
    const { tools } = await client.listTools();
    await client.close();
    return tools.map((t) => t.name).sort();
  }

  it.each([
    ["notesRead", ["notes_get", "notes_list", "notes_search", "notes_stats"]],
    ["notesWrite", ["notes_create", "notes_create_many", "notes_update"]],
    ["notesDelete", ["notes_delete"]],
    ["tagsRead", ["tags_get", "tags_list"]],
    ["tagsWrite", ["tags_attach", "tags_create", "tags_detach", "tags_update"]],
    ["tagsDelete", ["tags_delete"]],
    ["syncOnly", ["sync"]],
  ])("%s token lists exactly its tools", async (id, expected) => {
    expect(await list(id)).toEqual(expected);
  });

  async function rawStatus(id: string, env: Record<string, string>) {
    const s = await start({ tokens, policy: loadPolicy(env), getClient: fakeSn });
    const res = await send(s, {
      method: "POST",
      path: "/mcp",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: `127.0.0.1:${s.port}`,
        Authorization: `Bearer ${bearer[id]}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    return { status: res.status, body: res.body };
  }

  it("notes:purge exposes notes_delete only when SN_ALLOW_PERMANENT_DELETE=true", async () => {
    const denied = await rawStatus("notesPurge", {});
    expect(denied.status).toBe(403);
    expect(denied.body).toMatch(/no tools/);
    expect(await list("notesPurge", { SN_ALLOW_PERMANENT_DELETE: "true" })).toEqual([
      "notes_delete",
    ]);
  });

  it("SN_READ_ONLY caps a write token", async () => {
    expect((await rawStatus("notesWrite", { SN_READ_ONLY: "true" })).status).toBe(403);
  });

  it("denies tools/call for a tool outside the token's scopes", async () => {
    const sn = fakeSn();
    const s = await start({ tokens, getClient: () => sn });
    const client = await connectMcp(s, bearer.notesRead as string);
    const res = await client.callTool({
      name: "notes_create",
      arguments: { title: "t", text: "x" },
    });
    await client.close();
    expect(res.isError).toBe(true);
    expect(sn.createNote).not.toHaveBeenCalled();
  });

  async function deleteAs(id: string, env: Record<string, string>) {
    const sn = fakeSn();
    const s = await start({ tokens, policy: loadPolicy(env), getClient: () => sn });
    const client = await connectMcp(s, bearer[id] as string);
    const res = await client.callTool({
      name: "notes_delete",
      arguments: { uuid: NOTE_UUID, permanent: true },
    });
    await client.close();
    return { res, sn };
  }

  it("notes_delete permanent:true needs notes:purge", async () => {
    const { res, sn } = await deleteAs("notesDelete", {
      SN_ALLOW_PERMANENT_DELETE: "true",
    });
    expect(res.isError).toBe(true);
    expect(sn.deleteNote).not.toHaveBeenCalled();
  });

  it("notes_delete permanent:true needs SN_ALLOW_PERMANENT_DELETE even with notes:purge", async () => {
    const { res, sn } = await deleteAs("trashAndPurge", {});
    expect(res.isError).toBe(true);
    expect(sn.deleteNote).not.toHaveBeenCalled();
  });

  it("notes_delete permanent:true succeeds with notes:purge and SN_ALLOW_PERMANENT_DELETE", async () => {
    const { res, sn } = await deleteAs("trashAndPurge", {
      SN_ALLOW_PERMANENT_DELETE: "true",
    });
    expect(res.isError).toBeFalsy();
    expect(sn.deleteNote).toHaveBeenCalledWith(NOTE_UUID, true);
  });
});

describe("request controls", () => {
  const { tokens, bearer } = mint({ reader: ["notes:read"] });
  const listBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

  function post(
    s: Started,
    opts: { headers?: Record<string, string | number>; body?: string | Buffer } = {},
  ) {
    return send(s, {
      method: "POST",
      path: "/mcp",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: `127.0.0.1:${s.port}`,
        Authorization: `Bearer ${bearer.reader}`,
        ...opts.headers,
      },
      body: opts.body ?? listBody,
    });
  }

  it("answers 503 with Retry-After before the initial sync has finished", async () => {
    const s = await start({ tokens, getClient: () => undefined });
    const res = await post(s);
    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBeDefined();
  });

  it.each(["text/plain", "application/x-www-form-urlencoded", "application/jsonx", ""])(
    "answers 415 for Content-Type %j",
    async (ct) => {
      const s = await start({ tokens, getClient: fakeSn });
      expect((await post(s, { headers: { "Content-Type": ct } })).status).toBe(415);
    },
  );

  it("accepts application/json with parameters", async () => {
    const s = await start({ tokens, getClient: fakeSn });
    const res = await post(s, {
      headers: { "Content-Type": "Application/JSON; charset=utf-8" },
    });
    expect(res.status).toBe(200);
  });

  it("answers 415 before reading a non-JSON body", async () => {
    const s = await start({ tokens, getClient: fakeSn });
    const res = await post(s, {
      headers: { "Content-Type": "text/plain" },
      body: "hello there",
    });
    expect(res.status).toBe(415);
  });

  it("answers 400 with a JSON-RPC parse error for malformed JSON", async () => {
    const s = await start({ tokens, getClient: fakeSn });
    const res = await post(s, { body: "{not json" });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32700 },
      id: null,
    });
  });

  describe("body size limit", () => {
    const small = { maxBodyBytes: 1024 } as HttpConfig;

    it("answers 413 when Content-Length exceeds the limit", async () => {
      const s = await start({ tokens, getClient: fakeSn, config: small });
      const res = await post(s, { body: Buffer.alloc(4096, 0x20) });
      expect(res.status).toBe(413);
    });

    it("answers 413 for a chunked body that grows past the limit", async () => {
      const s = await start({ tokens, getClient: fakeSn, config: small });
      const res = await new Promise<Res>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: s.port,
            method: "POST",
            path: "/mcp",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Host: `127.0.0.1:${s.port}`,
              Authorization: `Bearer ${bearer.reader}`,
              "Transfer-Encoding": "chunked",
            },
          },
          (r) => {
            r.resume();
            r.on("end", () =>
              resolve({ status: r.statusCode ?? 0, headers: r.headers, body: "" }),
            );
          },
        );
        req.on("error", reject);
        // Keep streaming without ever ending: the server must answer once
        // the limit is crossed rather than wait for the whole body.
        const timer = setInterval(() => {
          if (!req.destroyed) req.write(Buffer.alloc(512, 0x20));
        }, 5);
        req.on("close", () => clearInterval(timer));
        setTimeout(() => clearInterval(timer), 3000);
      });
      expect(res.status).toBe(413);
    });

    it("accepts a body at the limit", async () => {
      const s = await start({ tokens, getClient: fakeSn, config: small });
      const body = listBody.padEnd(1024, " ");
      expect((await post(s, { body })).status).toBe(200);
    });
  });

  it("answers 429 with Retry-After once a token exceeds its rate limit", async () => {
    const two = mint({ a: ["notes:read"], b: ["notes:read"] });
    const s = await start({
      tokens: two.tokens,
      getClient: fakeSn,
      config: { rateLimitPerMin: 2 } as HttpConfig,
    });
    const as = (id: string) =>
      post(s, { headers: { Authorization: `Bearer ${two.bearer[id]}` } });
    expect((await as("a")).status).toBe(200);
    expect((await as("a")).status).toBe(200);
    const limited = await as("a");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    // Buckets are per token.
    expect((await as("b")).status).toBe(200);
  });

  it("answers 503 when MCP_HTTP_MAX_CONCURRENT requests are already in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sn = fakeSn();
    vi.mocked(sn.getNote).mockImplementation(async () => {
      await gate;
      return undefined;
    });
    const s = await start({
      tokens,
      getClient: () => sn,
      config: { maxConcurrent: 1 } as HttpConfig,
    });
    const callBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "notes_get", arguments: { uuid: NOTE_UUID } },
    });
    const first = post(s, { body: callBody });
    await vi.waitFor(() => expect(sn.getNote).toHaveBeenCalled());
    const second = await post(s);
    expect(second.status).toBe(503);
    expect(second.headers["retry-after"]).toBeDefined();
    release();
    expect((await first).status).toBe(200);
    // The slot is freed once the first request completes.
    await vi.waitFor(async () => expect((await post(s)).status).toBe(200));
  });

  it("keeps the concurrency slot until the tool settles when the client disconnects", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sn = fakeSn();
    vi.mocked(sn.getNote).mockImplementation(async () => {
      await gate;
      return undefined;
    });
    const s = await start({
      tokens,
      getClient: () => sn,
      config: { maxConcurrent: 1 } as HttpConfig,
    });
    const aborted = httpRequest({
      host: "127.0.0.1",
      port: s.port,
      method: "POST",
      path: "/mcp",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: `127.0.0.1:${s.port}`,
        Authorization: `Bearer ${bearer.reader}`,
      },
    });
    aborted.on("error", () => {});
    aborted.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "notes_get", arguments: { uuid: NOTE_UUID } },
      }),
    );
    await vi.waitFor(() => expect(sn.getNote).toHaveBeenCalled());
    aborted.destroy();
    // Give the server time to observe the closed socket.
    await new Promise((r) => setTimeout(r, 50));
    // The Standard Notes call is still running: the slot must stay taken.
    expect((await post(s)).status).toBe(503);
    release();
    await vi.waitFor(async () => expect((await post(s)).status).toBe(200));
  });

  it("rejects JSON-RPC batches with 400 before any tool runs", async () => {
    const sn = fakeSn();
    const s = await start({ tokens, getClient: () => sn });
    const call = (id: number) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "notes_get", arguments: { uuid: NOTE_UUID } },
    });
    const res = await post(s, { body: JSON.stringify([call(1), call(2)]) });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600 },
    });
    expect(sn.getNote).not.toHaveBeenCalled();
  });
});

describe("audit log", () => {
  const { tokens, bearer } = mint({ writer: ["notes:write"], reader: ["notes:read"] });
  const SECRET_BODY = "my diary: the vault combination is 31-41-59";

  function captureStderr() {
    const lines: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        lines.push(String(chunk));
        return true;
      });
    return { lines, restore: () => spy.mockRestore() };
  }

  function auditRecords(lines: string[]) {
    return lines
      .filter((l) => l.startsWith("[info] mcp request "))
      .map((l) => JSON.parse(l.slice("[info] mcp request ".length)) as Record<string, unknown>);
  }

  it("logs token id, method, tool, status, outcome and latency per request, never content", async () => {
    const sn = fakeSn();
    const s = await start({ tokens, getClient: () => sn });
    const cap = captureStderr();
    try {
      const client = await connectMcp(s, bearer.writer as string);
      await client.callTool({
        name: "notes_create",
        arguments: { title: "Diary", text: SECRET_BODY },
      });
      await client.close();
    } finally {
      cap.restore();
    }
    const all = cap.lines.join("");
    expect(all).not.toContain(SECRET_BODY);
    expect(all).not.toContain("Diary");
    expect(all).not.toContain(bearer.writer);
    const call = auditRecords(cap.lines).find((r) => r.method === "tools/call");
    expect(call).toMatchObject({
      tokenId: "writer",
      method: "tools/call",
      tool: "notes_create",
      status: 200,
      outcome: "ok",
    });
    expect(typeof call?.latencyMs).toBe("number");
    expect(Object.keys(call ?? {}).sort()).toEqual(
      ["latencyMs", "method", "outcome", "status", "tokenId", "tool"].sort(),
    );
  });

  it("records a failing tool call as an error", async () => {
    const sn = fakeSn();
    vi.mocked(sn.getNote).mockRejectedValue(new Error("boom"));
    const s = await start({ tokens, getClient: () => sn });
    const cap = captureStderr();
    try {
      const client = await connectMcp(s, bearer.reader as string);
      await client.callTool({ name: "notes_get", arguments: { uuid: NOTE_UUID } });
      await client.close();
    } finally {
      cap.restore();
    }
    const call = auditRecords(cap.lines).find((r) => r.method === "tools/call");
    expect(call).toMatchObject({ tool: "notes_get", status: 200, outcome: "error" });
  });

  it("does not record a tool call that never reached its handler as ok", async () => {
    const s = await start({ tokens, getClient: fakeSn });
    const cap = captureStderr();
    try {
      const client = await connectMcp(s, bearer.reader as string);
      await client.callTool({ name: "notes_create", arguments: { title: "t", text: "x" } });
      await client.callTool({ name: "notes_get", arguments: { uuid: "nope" } });
      await client.close();
    } finally {
      cap.restore();
    }
    const calls = auditRecords(cap.lines).filter((r) => r.method === "tools/call");
    expect(calls.map((r) => [r.tool, r.outcome])).toEqual([
      ["notes_create", "error"],
      ["notes_get", "error"],
    ]);
  });

  it("logs rejected requests without a token id", async () => {
    const s = await start({ tokens });
    const cap = captureStderr();
    try {
      await send(s, {
        method: "POST",
        path: "/mcp",
        headers: {
          "Content-Type": "application/json",
          Host: `127.0.0.1:${s.port}`,
          Authorization: "Bearer nope",
        },
        body: "{}",
      });
    } finally {
      cap.restore();
    }
    expect(auditRecords(cap.lines)).toEqual([
      expect.objectContaining({ status: 401, outcome: "unauthorized" }),
    ]);
    expect(cap.lines.join("")).not.toContain("tokenId");
  });
});

describe("server hardening", () => {
  it("sets header, request and keep-alive timeouts", () => {
    const server = createHttpServer({
      config: { allowedOrigins: [], maxBodyBytes: 1, rateLimitPerMin: 1, maxConcurrent: 1 } as unknown as HttpConfig,
      policy: loadPolicy({}),
      tokens: [],
      getClient: () => undefined,
    });
    expect(server.headersTimeout).toBe(15_000);
    expect(server.requestTimeout).toBe(60_000);
    expect(server.keepAliveTimeout).toBe(5_000);
  });
});

describe("startHttpServer", () => {
  const { tokens } = mint({ reader: ["notes:read"] });
  const cfg = (host: string): HttpConfig => ({
    host,
    port: 0,
    tokensFile: "/unused",
    allowedOrigins: [],
    maxBodyBytes: 1024,
    rateLimitPerMin: 10,
    maxConcurrent: 2,
  });

  function captureStderr() {
    const lines: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        lines.push(String(chunk));
        return true;
      });
    return { lines, restore: () => spy.mockRestore() };
  }

  it("listens before connecting and turns ready once the client is up", async () => {
    let resolveClient!: (c: SnClient) => void;
    const connecting = new Promise<SnClient>((r) => (resolveClient = r));
    const cap = captureStderr();
    let started: Awaited<ReturnType<typeof startHttpServer>>;
    try {
      started = await startHttpServer({
        config: cfg("127.0.0.1"),
        policy: loadPolicy({}),
        tokens,
        connect: () => connecting,
      });
    } finally {
      cap.restore();
    }
    servers.push(started.server);
    const s = { port: started.port, url: `http://127.0.0.1:${started.port}` };
    expect((await send(s, { path: "/readyz" })).status).toBe(503);
    resolveClient({ needsRelogin: () => false } as SnClient);
    await started.ready;
    expect((await send(s, { path: "/readyz" })).status).toBe(200);
    expect(cap.lines.join("")).not.toMatch(/TLS/);
  });

  it("warns that TLS must be terminated upstream when bound off loopback", async () => {
    const cap = captureStderr();
    let started: Awaited<ReturnType<typeof startHttpServer>>;
    try {
      started = await startHttpServer({
        config: cfg("0.0.0.0"),
        policy: loadPolicy({}),
        tokens,
        connect: async () => ({}) as SnClient,
      });
      await started.ready;
    } finally {
      cap.restore();
    }
    servers.push(started.server);
    expect(cap.lines.join("")).toMatch(/\[warn\].*non-loopback.*TLS/);
  });

  it("stays up, not ready, when the stored session needs a re-login (no restart loop)", async () => {
    const cap = captureStderr();
    let started: Awaited<ReturnType<typeof startHttpServer>>;
    try {
      started = await startHttpServer({
        config: cfg("127.0.0.1"),
        policy: loadPolicy({}),
        tokens,
        connect: async () => {
          throw new ReloginRequiredError();
        },
      });
      await started.ready;
    } finally {
      cap.restore();
    }
    servers.push(started.server);
    expect(started.server.listening).toBe(true);
    const s = { port: started.port, url: `http://127.0.0.1:${started.port}` };
    expect((await send(s, { path: "/healthz" })).status).toBe(200);
    const ready = await send(s, { path: "/readyz" });
    expect(ready.status).toBe(503);
    expect(JSON.parse(ready.body)).toEqual({ status: "relogin_required" });
    expect(cap.lines.join("")).toMatch(/\[error\].*re-login required/i);
  });

  it("closes the server and rejects when the client cannot connect", async () => {
    const cap = captureStderr();
    try {
      const started = await startHttpServer({
        config: cfg("127.0.0.1"),
        policy: loadPolicy({}),
        tokens,
        connect: async () => {
          throw new Error("no session");
        },
      });
      await expect(started.ready).rejects.toThrow(/no session/);
      expect(started.server.listening).toBe(false);
    } finally {
      cap.restore();
    }
  });
});
