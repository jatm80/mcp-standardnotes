import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// Keep the keychain (native keytar) out of this unit test.
vi.mock("./sn/client.js", () => ({ createClientFromSession: vi.fn() }));

import { PERMANENT_DELETE } from "./http/scopes.js";
import { loadPolicy } from "./security/policy.js";
import { buildMcpServer } from "./server.js";
import type { SnClient } from "./sn/client.js";

const READ_TOOLS = [
  "notes_get",
  "notes_list",
  "notes_search",
  "notes_stats",
  "sync",
  "tags_get",
  "tags_list",
];

async function toolNames(env: Record<string, string>): Promise<string[]> {
  const server = buildMcpServer({} as SnClient, loadPolicy(env));
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientT);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map((t) => t.name).sort();
}

describe("buildMcpServer tool registration", () => {
  it("registers every tool by default", async () => {
    expect(await toolNames({})).toEqual(
      [
        ...READ_TOOLS,
        "notes_create",
        "notes_create_many",
        "notes_delete",
        "notes_update",
        "tags_attach",
        "tags_create",
        "tags_delete",
        "tags_detach",
        "tags_update",
      ].sort(),
    );
  });

  it("registers only read tools with SN_READ_ONLY=true", async () => {
    expect(await toolNames({ SN_READ_ONLY: "true" })).toEqual(READ_TOOLS);
  });

  it("omits tags_delete with SN_ALLOW_TAG_DELETE=false", async () => {
    const names = await toolNames({ SN_ALLOW_TAG_DELETE: "false" });
    expect(names).not.toContain("tags_delete");
    expect(names).toContain("tags_create");
  });
});

describe("buildMcpServer identity", () => {
  it("reports the package.json version to clients", async () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    const server = buildMcpServer({} as SnClient, loadPolicy({}));
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientT);
    expect(client.getServerVersion()).toMatchObject({
      name: "mcp-standardnotes",
      version: pkg.version,
    });
    await client.close();
  });
});

describe("buildMcpServer input schemas", () => {
  async function connected() {
    const server = buildMcpServer({} as SnClient, loadPolicy({}));
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientT);
    return client;
  }

  // Refined schemas (updateInput/tagsUpdateInput) must still advertise their
  // properties; an empty JSON schema would let clients send anything.
  it("advertises the properties of refined update schemas", async () => {
    const client = await connected();
    const { tools } = await client.listTools();
    await client.close();
    const props = (name: string) =>
      Object.keys(
        (tools.find((t) => t.name === name)?.inputSchema.properties ??
          {}) as Record<string, unknown>,
      ).sort();
    expect(props("notes_update")).toEqual(
      ["noteType", "tags", "text", "title", "uuid"],
    );
    expect(props("tags_update")).toEqual(["parent", "title", "uuid"]);
    expect(
      tools.find((t) => t.name === "notes_get")?.inputSchema.required,
    ).toEqual(["uuid"]);
  });

  it("rejects a malformed uuid before reaching the client", async () => {
    const client = await connected();
    const res = await client.callTool({
      name: "notes_get",
      arguments: { uuid: "not-a-uuid" },
    });
    await client.close();
    expect(res.isError).toBe(true);
  });
});

describe("buildMcpServer tool access", () => {
  const UUID = "0b7c6a8e-1d2f-4c3b-9a8e-7f6d5c4b3a21";

  async function connect(
    allowed: string[],
    env: Record<string, string> = {},
    client: Partial<SnClient> = {},
  ) {
    const server = buildMcpServer(client as SnClient, loadPolicy(env), {
      allowed: new Set(allowed),
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const c = new Client({ name: "test", version: "0.0.0" });
    await c.connect(clientT);
    return c;
  }

  it("registers only the allowed tools", async () => {
    const c = await connect(["notes_get", "sync"]);
    const { tools } = await c.listTools();
    await c.close();
    expect(tools.map((t) => t.name).sort()).toEqual(["notes_get", "sync"]);
  });

  it("still applies the policy on top of the allowed set", async () => {
    const c = await connect(["notes_get", "notes_create"], {
      SN_READ_ONLY: "true",
    });
    const { tools } = await c.listTools();
    await c.close();
    expect(tools.map((t) => t.name)).toEqual(["notes_get"]);
  });

  it("reports an unregistered tool as unknown", async () => {
    const c = await connect(["notes_get"]);
    const res = await c.callTool({
      name: "notes_create",
      arguments: { title: "t", text: "x" },
    });
    await c.close();
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/not found/i);
  });

  describe("notes_delete trash vs purge", () => {
    const PURGE_ON = { SN_ALLOW_PERMANENT_DELETE: "true" };

    function fakeClient() {
      return {
        getNote: vi.fn().mockResolvedValue(undefined),
        deleteNote: vi.fn().mockResolvedValue(undefined),
        sync: vi.fn().mockResolvedValue({}),
      };
    }

    it("registers notes_delete for a purge-only grant", async () => {
      const c = await connect([PERMANENT_DELETE], PURGE_ON);
      const { tools } = await c.listTools();
      await c.close();
      expect(tools.map((t) => t.name)).toEqual(["notes_delete"]);
    });

    it("refuses a trash delete without the trash permission", async () => {
      const sn = fakeClient();
      const c = await connect([PERMANENT_DELETE], PURGE_ON, sn);
      const res = await c.callTool({
        name: "notes_delete",
        arguments: { uuid: UUID },
      });
      await c.close();
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toMatch(/not authorised/);
      expect(sn.deleteNote).not.toHaveBeenCalled();
    });

    it("refuses a permanent delete without the purge permission", async () => {
      const sn = fakeClient();
      const c = await connect(["notes_delete"], PURGE_ON, sn);
      const res = await c.callTool({
        name: "notes_delete",
        arguments: { uuid: UUID, permanent: true },
      });
      await c.close();
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toMatch(/not authorised.*notes:purge/);
      expect(sn.deleteNote).not.toHaveBeenCalled();
    });

    it("allows a permanent delete with the purge permission", async () => {
      const sn = fakeClient();
      const c = await connect([PERMANENT_DELETE], PURGE_ON, sn);
      const res = await c.callTool({
        name: "notes_delete",
        arguments: { uuid: UUID, permanent: true },
      });
      await c.close();
      expect(res.isError).toBeFalsy();
      expect(sn.deleteNote).toHaveBeenCalledWith(UUID, true);
    });
  });
});
