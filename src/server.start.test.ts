import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  serverSide: undefined as unknown,
  stdioCount: 0,
  http: [] as Array<{ server: import("node:http").Server; port: number }>,
}));

// Keep the keychain (native keytar) and any SN network access out of this test.
vi.mock("./sn/client.js", () => ({
  createClientFromSession: vi.fn(async () => ({ needsRelogin: () => false })),
}));
// Stand in for the process's stdin/stdout with an in-memory pair.
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: vi.fn(function () {
    h.stdioCount++;
    return h.serverSide;
  }),
}));

// Pass-through, only to learn the ephemeral port and close the server.
vi.mock("./http/server.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./http/server.js")>();
  return {
    ...real,
    startHttpServer: vi.fn(async (opts: Parameters<typeof real.startHttpServer>[0]) => {
      const started = await real.startHttpServer(opts);
      h.http.push(started);
      return started;
    }),
  };
});

import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateToken } from "./http/tokens.js";
import { createClientFromSession } from "./sn/client.js";
import { startServer } from "./server.js";

const ALL_TOOLS = [
  "notes_create",
  "notes_create_many",
  "notes_delete",
  "notes_get",
  "notes_list",
  "notes_search",
  "notes_stats",
  "notes_update",
  "sync",
  "tags_attach",
  "tags_create",
  "tags_delete",
  "tags_detach",
  "tags_get",
  "tags_list",
  "tags_update",
];

let stderr: string[];
beforeEach(() => {
  h.stdioCount = 0;
  vi.mocked(createClientFromSession).mockClear();
  stderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => {
    stderr.push(String(c));
    return true;
  });
  vi.stubEnv("SN_EMAIL", "user@example.com");
});
afterEach(async () => {
  await Promise.all(
    h.http.splice(0).map(({ server }) => new Promise((r) => server.close(r))),
  );
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("startServer — stdio (default, regression)", () => {
  it("serves every tool over stdio when MCP_TRANSPORT is unset", async () => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    h.serverSide = serverT;
    const stdout = vi.spyOn(process.stdout, "write");

    await startServer();

    expect(h.stdioCount).toBe(1);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientT);
    const { tools } = await client.listTools();
    await client.close();
    expect(tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.join("")).toContain("MCP StandardNotes ready on stdio");
  });

  it("ignores HTTP settings entirely in stdio mode", async () => {
    h.serverSide = InMemoryTransport.createLinkedPair()[1];
    vi.stubEnv("MCP_HTTP_PORT", "not-a-port");
    vi.stubEnv("MCP_AUTH_TOKENS_FILE", "");
    await expect(startServer()).resolves.toBeUndefined();
    expect(h.stdioCount).toBe(1);
  });
});

describe("startServer — http", () => {
  it("refuses to start without MCP_AUTH_TOKENS_FILE, before touching the session", async () => {
    vi.stubEnv("MCP_TRANSPORT", "http");
    await expect(startServer()).rejects.toThrow(/MCP_AUTH_TOKENS_FILE is required/);
    expect(createClientFromSession).not.toHaveBeenCalled();
    expect(h.stdioCount).toBe(0);
  });

  it("rejects an unknown MCP_TRANSPORT", async () => {
    vi.stubEnv("MCP_TRANSPORT", "websocket");
    await expect(startServer()).rejects.toThrow(/MCP_TRANSPORT/);
  });

  it("serves health probes and stays off stdio when MCP_TRANSPORT=http", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-sn-start-"));
    const file = join(dir, "tokens.json");
    writeFileSync(
      file,
      JSON.stringify([{ id: "hermes", sha256: generateToken().sha256, scopes: ["sync"] }]),
    );
    vi.stubEnv("MCP_TRANSPORT", "http");
    vi.stubEnv("MCP_AUTH_TOKENS_FILE", file);
    vi.stubEnv("MCP_HTTP_PORT", "0");

    await startServer();

    expect(h.stdioCount).toBe(0);
    expect(createClientFromSession).toHaveBeenCalledTimes(1);
    const port = h.http[0]?.port;
    const status = await new Promise<number>((resolve, reject) => {
      request({ host: "127.0.0.1", port, path: "/readyz" }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      })
        .on("error", reject)
        .end();
    });
    expect(status).toBe(200);
  });
});
