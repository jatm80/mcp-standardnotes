import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();

vi.mock("keytar", () => ({
  default: {
    setPassword: vi.fn(async (_s: string, a: string, p: string) => {
      store.set(a, p);
    }),
    getPassword: vi.fn(async (_s: string, a: string) => store.get(a) ?? null),
    deletePassword: vi.fn(async (_s: string, a: string) => store.delete(a)),
  },
}));

import { deleteSession, loadSession, saveSession } from "./session.js";

describe("session storage", () => {
  beforeEach(() => store.clear());

  it("round-trips a session", async () => {
    await saveSession("a@b.co", {
      serverUrl: "https://api.standardnotes.com",
      email: "a@b.co",
      sessionPayload: { access_token: "a", refresh_token: "b" },
      masterKeyHex: "00".repeat(32),
      keyParams: { version: "004" },
      savedAt: new Date().toISOString(),
    });
    const loaded = await loadSession("a@b.co");
    expect(loaded?.email).toBe("a@b.co");
    expect(loaded?.keyParams).toEqual({ version: "004" });
  });

  it("returns null when missing", async () => {
    expect(await loadSession("missing@x.co")).toBeNull();
  });

  it("throws on corrupt payload", async () => {
    store.set("corrupt@x.co", "{not json");
    await expect(loadSession("corrupt@x.co")).rejects.toThrow(/corrupt/);
  });

  it("deletes", async () => {
    await saveSession("a@b.co", {
      serverUrl: "u",
      email: "a@b.co",
      sessionPayload: { access_token: "", refresh_token: "" },
      masterKeyHex: "00".repeat(32),
      keyParams: {},
      savedAt: "",
    });
    expect(await deleteSession("a@b.co")).toBe(true);
    expect(await loadSession("a@b.co")).toBeNull();
  });

  it("rejects empty email", async () => {
    await expect(loadSession("")).rejects.toThrow(/email/);
  });
});

describe("session storage with SN_CREDENTIAL_STORE=encrypted-file", () => {
  let dir: string;
  const saved = { ...process.env };

  beforeEach(async () => {
    store.clear();
    dir = await mkdtemp(join(tmpdir(), "sn-session-"));
    const keyFile = join(dir, "store.key");
    await writeFile(keyFile, "ab".repeat(32));
    process.env.SN_CREDENTIAL_STORE = "encrypted-file";
    process.env.SN_STORE_FILE = join(dir, "session.enc");
    process.env.SN_STORE_KEY_FILE = keyFile;
    delete process.env.SN_SERVER_URL;
  });

  afterEach(async () => {
    process.env = { ...saved };
    await rm(dir, { recursive: true, force: true });
  });

  it("persists to the encrypted file instead of the keychain", async () => {
    await saveSession("a@b.co", {
      serverUrl: "https://api.standardnotes.com",
      email: "a@b.co",
      sessionPayload: { access_token: "acc", refresh_token: "ref" },
      masterKeyHex: "00".repeat(32),
      keyParams: {},
      savedAt: "now",
    });
    expect(store.size).toBe(0);
    expect(await readFile(join(dir, "session.enc"), "utf8")).not.toContain("acc");
    expect((await loadSession("a@b.co"))?.sessionPayload.access_token).toBe("acc");
    expect(await deleteSession("a@b.co")).toBe(true);
  });
});
