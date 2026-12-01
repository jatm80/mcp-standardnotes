import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DecryptedNote } from "./protocol004.js";

// Concurrency guarantees of the shared SnClient (HTTP mode serves many
// requests from one client). HTTP and decryption are mocked; no keys or
// ciphertext fixtures.

const { syncMock, refreshMock, saveSessionMock, notesByUuid } = vi.hoisted(() => ({
  syncMock: vi.fn(),
  refreshMock: vi.fn(),
  saveSessionMock: vi.fn(),
  notesByUuid: new Map<string, unknown>(),
}));

vi.mock("./http.js", async () => {
  const actual = await vi.importActual<typeof import("./http.js")>("./http.js");
  return { ...actual, sync: syncMock, refreshSession: refreshMock };
});

vi.mock("./session.js", () => ({
  loadSession: vi.fn(async () => ({
    serverUrl: "https://api.standardnotes.com",
    email: "a@b.co",
    sessionPayload: { access_token: "tok1", refresh_token: "ref1" },
    masterKeyHex: "00".repeat(32),
    keyParams: { version: "004", identifier: "a@b.co", pw_nonce: "n" },
    savedAt: "2026-01-01T00:00:00Z",
  })),
  saveSession: saveSessionMock,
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

import { SnApiError } from "./http.js";
import { createClientFromSession } from "./client.js";
import { ReloginRequiredError } from "./errors.js";

const ITEMS_KEY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOTE = "11111111-1111-4111-8111-111111111111";

function note(over: Partial<DecryptedNote> = {}): DecryptedNote {
  return {
    uuid: NOTE,
    title: "Groceries",
    text: "apples",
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

const pull = () => ({
  retrieved_items: [raw(ITEMS_KEY, "SN|ItemsKey"), raw(NOTE, "Note")],
  saved_items: [],
  conflicts: [],
  sync_token: "t",
});

type SyncParams = { items?: Array<{ uuid: string }> };

async function client() {
  notesByUuid.clear();
  notesByUuid.set(NOTE, note());
  syncMock.mockResolvedValue(pull());
  return createClientFromSession({
    serverUrl: "https://api.standardnotes.com",
    email: "a@b.co",
  });
}

beforeEach(() => {
  syncMock.mockReset();
  refreshMock.mockReset();
  saveSessionMock.mockReset();
});

describe("token refresh under concurrency", () => {
  it("concurrent 401s trigger exactly one refresh, shared by every caller", async () => {
    const c = await client();
    // The access token expires: only the refreshed one is accepted.
    syncMock.mockImplementation(async (cfg: { authToken: string }) => {
      await new Promise((r) => setTimeout(r, 1));
      if (cfg.authToken !== "tok2") {
        throw new SnApiError("expired", "invalid-auth", 401, undefined);
      }
      return pull();
    });
    refreshMock.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { access_token: "tok2", refresh_token: "ref2" };
    });

    const results = await Promise.all([c.sync(), c.sync(), c.sync()]);

    expect(results).toHaveLength(3);
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(refreshMock).toHaveBeenCalledWith(
      { serverUrl: "https://api.standardnotes.com" },
      "tok1",
      "ref1",
    );
    // The rotated tokens are persisted.
    expect(saveSessionMock).toHaveBeenCalledWith(
      "a@b.co",
      expect.objectContaining({
        sessionPayload: { access_token: "tok2", refresh_token: "ref2" },
      }),
    );
  });
});

describe("serialisation of reads, writes and syncs", () => {
  it("never has two SN sync requests in flight, whatever mix of calls arrives", async () => {
    const c = await client();
    let inFlight = 0;
    let maxInFlight = 0;
    syncMock.mockImplementation(async (_cfg: unknown, params: SyncParams) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      if (params.items?.length) {
        return {
          retrieved_items: [],
          saved_items: params.items,
          conflicts: [],
          sync_token: "t2",
        };
      }
      return pull();
    });

    await Promise.all([
      c.sync(),
      c.updateNote({ uuid: NOTE, title: "Renamed" }),
      c.createNote({ title: "New", text: "body" }),
      c.deleteNote(NOTE, false),
      c.sync(),
    ]);

    expect(maxInFlight).toBe(1);
  });

  it("a read issued after a write observes that write", async () => {
    const c = await client();
    syncMock.mockImplementation(async (_cfg: unknown, params: SyncParams) => {
      await new Promise((r) => setTimeout(r, 2));
      return params.items?.length
        ? { retrieved_items: [], saved_items: params.items, conflicts: [], sync_token: "t2" }
        : pull();
    });

    const [, read] = await Promise.all([
      c.deleteNote(NOTE, false),
      c.getNote(NOTE),
    ]);

    expect(read?.trashed).toBe(true);
  });
});

describe("session persistence", () => {
  it("persists the sync token a write receives", async () => {
    const c = await client();
    saveSessionMock.mockClear();
    syncMock.mockImplementation(async (_cfg: unknown, params: SyncParams) =>
      params.items?.length
        ? { retrieved_items: [], saved_items: params.items, conflicts: [], sync_token: "after-write" }
        : pull(),
    );
    await c.createNote({ title: "New", text: "body" });

    expect(saveSessionMock).toHaveBeenLastCalledWith(
      "a@b.co",
      expect.objectContaining({ syncToken: "after-write" }),
    );
  });
});

describe("refresh token expiry", () => {
  function expiredAccessToken() {
    syncMock.mockImplementation(async (cfg: { authToken: string }) => {
      if (cfg.authToken === "tok1") {
        throw new SnApiError("expired", "invalid-auth", 401, undefined);
      }
      return pull();
    });
  }

  it("marks the client as needing re-login, logs it once, and stops calling SN", async () => {
    const c = await client();
    expect(c.needsRelogin()).toBe(false);
    expiredAccessToken();
    refreshMock.mockRejectedValue(
      new SnApiError("Refresh token has expired.", "expired-refresh-token", 400, undefined),
    );
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await expect(c.sync()).rejects.toThrow(/re-login required/i);
      expect(c.needsRelogin()).toBe(true);
      const logged = stderr.mock.calls.map((a) => String(a[0])).join("");
      expect(logged).toMatch(/\[error\].*re-login required/i);

      syncMock.mockClear();
      await expect(c.sync()).rejects.toThrow(/re-login required/i);
      await expect(c.getNote(NOTE)).resolves.toBeTruthy(); // cached reads within TTL still work
      expect(syncMock).not.toHaveBeenCalled();
      expect(refreshMock).toHaveBeenCalledTimes(1);
    } finally {
      stderr.mockRestore();
    }
  });

  it("treats a transient refresh failure as retryable, not as a lost session", async () => {
    const c = await client();
    expiredAccessToken();
    refreshMock.mockRejectedValueOnce(new SnApiError("unavailable", undefined, 503, undefined));
    refreshMock.mockResolvedValueOnce({ access_token: "tok2", refresh_token: "ref2" });

    await expect(c.sync()).rejects.toThrow(/refresh failed/i);
    expect(c.needsRelogin()).toBe(false);
    await expect(c.sync()).resolves.toBeTruthy();
    expect(refreshMock).toHaveBeenCalledTimes(2);
  });

  it("fails startup with a typed ReloginRequiredError when the stored refresh token is dead", async () => {
    notesByUuid.clear();
    expiredAccessToken();
    refreshMock.mockRejectedValue(
      new SnApiError("invalid", "invalid-refresh-token", 401, undefined),
    );
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await expect(
        createClientFromSession({ serverUrl: "https://api.standardnotes.com", email: "a@b.co" }),
      ).rejects.toBeInstanceOf(ReloginRequiredError);
    } finally {
      stderr.mockRestore();
    }
  });
});
