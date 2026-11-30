import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DecryptedNote } from "./protocol004.js";

// Exercises the client's read paths over a small fake vault. Decryption is
// mocked: each raw note item maps to a fixture DecryptedNote by uuid, so the
// test needs no keys or ciphertext.

const { syncMock, notesByUuid } = vi.hoisted(() => ({
  syncMock: vi.fn(),
  notesByUuid: new Map<string, unknown>(),
}));

vi.mock("./http.js", async () => {
  const actual = await vi.importActual<typeof import("./http.js")>("./http.js");
  return { ...actual, sync: syncMock };
});

vi.mock("./session.js", () => ({
  loadSession: vi.fn(async () => ({
    serverUrl: "https://api.standardnotes.com",
    email: "a@b.co",
    sessionPayload: { access_token: "tok", refresh_token: "ref" },
    masterKeyHex: "00".repeat(32),
    keyParams: { version: "004", identifier: "a@b.co", pw_nonce: "n" },
    savedAt: "2026-01-01T00:00:00Z",
  })),
  saveSession: vi.fn(),
  deleteSession: vi.fn(),
}));

vi.mock("./protocol004.js", async () => {
  const actual =
    await vi.importActual<typeof import("./protocol004.js")>("./protocol004.js");
  return {
    ...actual,
    decryptItemsKey: vi.fn(async (item: { uuid: string }) => ({
      uuid: item.uuid,
      itemsKey: new Uint8Array(32),
      version: "004",
    })),
    decryptNote: vi.fn(async (item: { uuid: string }) => {
      const n = notesByUuid.get(item.uuid);
      if (!n) throw new Error("no fixture");
      return n;
    }),
  };
});

import { createClientFromSession } from "./client.js";

const ITEMS_KEY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLAIN = "11111111-1111-4111-8111-111111111111";
const PROTECTED = "22222222-2222-4222-8222-222222222222";

function note(over: Partial<DecryptedNote> & { uuid: string }): DecryptedNote {
  return {
    title: "",
    text: "",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    trashed: false,
    protected: false,
    locked: false,
    noteType: "plain-text",
    created_at_timestamp: 1,
    updated_at_timestamp: 1,
    ...over,
  };
}

function raw(uuid: string, content_type: string) {
  return {
    uuid,
    content_type,
    content: "",
    enc_item_key: "",
    items_key_id: ITEMS_KEY,
    created_at: "",
    updated_at: "",
    created_at_timestamp: 0,
    updated_at_timestamp: 0,
    deleted: false,
  };
}

let pullResponse: unknown;

async function vault(notes: DecryptedNote[]) {
  notesByUuid.clear();
  for (const n of notes) notesByUuid.set(n.uuid, n);
  pullResponse = {
    retrieved_items: [
      raw(ITEMS_KEY, "SN|ItemsKey"),
      ...notes.map((n) => raw(n.uuid, "Note")),
    ],
    saved_items: [],
    conflicts: [],
    sync_token: "t",
  };
  syncMock.mockResolvedValue(pullResponse);
  return createClientFromSession({
    serverUrl: "https://api.standardnotes.com",
    email: "a@b.co",
  });
}

describe("protected notes in client read paths", () => {
  beforeEach(() => syncMock.mockReset());

  it("searchNotes never matches a protected note (no content oracle)", async () => {
    const client = await vault([
      note({ uuid: PLAIN, title: "Groceries", text: "apple pie" }),
      note({ uuid: PROTECTED, title: "Diary", text: "apple secret", protected: true }),
    ]);

    const hits = await client.searchNotes("apple", 10);

    expect(hits.map((h) => h.uuid)).toEqual([PLAIN]);
    expect(await client.searchNotes("Diary", 10)).toEqual([]);
  });

  it("stats never surfaces a protected note and only counts them", async () => {
    const client = await vault([
      note({
        uuid: PLAIN,
        title: "Groceries",
        text: "abc",
        noteType: "plain-text",
        created_at_timestamp: 50,
        updated_at_timestamp: 50,
      }),
      note({
        uuid: PROTECTED,
        title: "Diary",
        text: "a much longer protected body",
        noteType: "markdown",
        protected: true,
        created_at_timestamp: 1,
        updated_at_timestamp: 99,
      }),
    ]);

    const stats = await client.stats();

    expect(stats.largest?.uuid).toBe(PLAIN);
    expect(stats.oldest?.uuid).toBe(PLAIN);
    expect(stats.newest?.uuid).toBe(PLAIN);
    expect(JSON.stringify(stats)).not.toContain("Diary");
    expect(JSON.stringify(stats)).not.toContain(PROTECTED);
    expect(stats.totalTextBytes).toBe(3);
    expect(stats.averageTextBytes).toBe(3);
    expect(stats.byNoteType).toEqual({ "plain-text": 1 });
    expect(stats.notes).toEqual({ total: 2, active: 2, trashed: 0, protected: 1 });
  });
});

describe("conflict errors do not echo server payloads", () => {
  beforeEach(() => syncMock.mockReset());

  const conflictWith = (uuid: string) => ({
    retrieved_items: [],
    saved_items: [],
    conflicts: [
      {
        type: "uuid_conflict",
        unsaved_item: { uuid, content: "004:LEAKED-CIPHERTEXT", enc_item_key: "004:LEAKED-KEY" },
        server_item: { uuid, content: "004:LEAKED-SERVER", user_uuid: "LEAKED-USER" },
      },
    ],
    sync_token: "t2",
  });

  // Pull syncs keep returning the vault; any push (items present) conflicts.
  function conflictOnPush() {
    syncMock.mockImplementation(
      async (_cfg: unknown, params: { items?: Array<{ uuid: string }> }) =>
        params?.items?.length ? conflictWith(params.items[0]!.uuid) : pullResponse,
    );
  }

  it("createNote reports only the conflict type and uuid", async () => {
    const client = await vault([]);
    conflictOnPush();

    const err = (await client
      .createNote({ title: "t", text: "b" })
      .catch((e: unknown) => e)) as Error;

    expect(err.message).toMatch(/uuid_conflict/);
    expect(err.message).not.toMatch(/LEAKED/);
  });

  it("createTag reports only the conflict type and uuid", async () => {
    const client = await vault([]);
    conflictOnPush();

    const err = (await client
      .createTag({ title: "t" })
      .catch((e: unknown) => e)) as Error;

    expect(err.message).toMatch(/uuid_conflict/);
    expect(err.message).not.toMatch(/LEAKED/);
  });
});
