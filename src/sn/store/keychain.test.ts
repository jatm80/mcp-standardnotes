import { describe, expect, it, vi } from "vitest";
import { createKeychainStore, loadKeytar, type KeytarLike } from "./keychain.js";
import type { StoredSession } from "./types.js";

function fakeKeytar(): KeytarLike & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  const k = (s: string, a: string) => `${s}/${a}`;
  return {
    entries,
    async getPassword(s, a) {
      return entries.get(k(s, a)) ?? null;
    },
    async setPassword(s, a, p) {
      entries.set(k(s, a), p);
    },
    async deletePassword(s, a) {
      return entries.delete(k(s, a));
    },
    async findCredentials() {
      return [];
    },
  };
}

const session: StoredSession = {
  serverUrl: "https://api.standardnotes.com",
  email: "a@b.co",
  sessionPayload: { access_token: "a", refresh_token: "b" },
  masterKeyHex: "00".repeat(32),
  keyParams: { version: "004" },
  savedAt: "2026-01-01T00:00:00.000Z",
};

describe("keychain credential store", () => {
  it("round-trips and deletes a session under the service name", async () => {
    const keytar = fakeKeytar();
    const store = createKeychainStore({ service: "svc", loadKeytar: async () => keytar });
    await store.save("a@b.co", session);
    expect([...keytar.entries.keys()]).toEqual(["svc/a@b.co"]);
    expect(await store.load("a@b.co")).toEqual(session);
    expect(await store.delete("a@b.co")).toBe(true);
    expect(await store.load("a@b.co")).toBeNull();
  });

  it("explains how to proceed when keytar is not installed", async () => {
    const missing = Object.assign(new Error("Cannot find package 'keytar'"), {
      code: "ERR_MODULE_NOT_FOUND",
    });
    const err = await loadKeytar(async () => {
      throw missing;
    }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/keytar/);
    expect((err as Error).message).toMatch(/SN_CREDENTIAL_STORE=encrypted-file/);
  });

  it("surfaces the missing-keytar error from every store operation", async () => {
    const store = createKeychainStore({
      service: "svc",
      loadKeytar: () => loadKeytar(async () => {
        throw new Error("libsecret-1.so.0: cannot open shared object file");
      }),
    });
    await expect(store.load("a@b.co")).rejects.toThrow(/SN_CREDENTIAL_STORE/);
    await expect(store.save("a@b.co", session)).rejects.toThrow(/SN_CREDENTIAL_STORE/);
    await expect(store.delete("a@b.co")).rejects.toThrow(/SN_CREDENTIAL_STORE/);
  });

  it("ready() fails fast when keytar cannot be loaded", async () => {
    const broken = createKeychainStore({
      service: "svc",
      loadKeytar: () => loadKeytar(async () => {
        throw new Error("Cannot find package 'keytar'");
      }),
    });
    await expect(broken.ready()).rejects.toThrow(/SN_CREDENTIAL_STORE=encrypted-file/);
    const ok = createKeychainStore({ service: "svc", loadKeytar: async () => fakeKeytar() });
    await expect(ok.ready()).resolves.toBeUndefined();
  });

  it("loads the real module lazily through dynamic import", async () => {
    vi.doMock("keytar", () => ({ default: fakeKeytar() }));
    try {
      const k = await loadKeytar();
      expect(typeof k.getPassword).toBe("function");
    } finally {
      vi.doUnmock("keytar");
    }
  });
});
