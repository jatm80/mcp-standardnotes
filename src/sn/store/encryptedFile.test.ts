import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "../crypto.js";
import { ReloginRequiredError } from "../errors.js";
import { createEncryptedFileStore, readStoreKeyFile } from "./encryptedFile.js";
import type { StoredSession } from "./types.js";

const SERVER = "https://api.standardnotes.com";

function session(over: Partial<StoredSession> = {}): StoredSession {
  return {
    serverUrl: SERVER,
    email: "a@b.co",
    sessionPayload: { access_token: "acc", refresh_token: "ref" },
    masterKeyHex: "11".repeat(32),
    keyParams: { version: "004", identifier: "a@b.co", pw_nonce: "n" },
    syncToken: "st",
    savedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sn-store-test-"));
  file = join(dir, "session.enc");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("encrypted-file credential store", () => {
  it("round-trips a session and never writes it in clear text", async () => {
    const store = createEncryptedFileStore({
      path: file,
      key: await randomBytes(32),
      serverUrl: SERVER,
    });
    await store.save("a@b.co", session());
    expect(await store.load("a@b.co")).toEqual(session());

    const onDisk = await readFile(file, "utf8");
    expect(onDisk).not.toContain("acc");
    expect(onDisk).not.toContain("11".repeat(32));
    expect(onDisk).not.toContain("a@b.co");
    expect(Object.keys(JSON.parse(onDisk)).sort()).toEqual(["ct", "nonce", "v"]);
  });

  it("returns null when no session file exists", async () => {
    const store = createEncryptedFileStore({
      path: file,
      key: await randomBytes(32),
      serverUrl: SERVER,
    });
    expect(await store.load("a@b.co")).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "writes the file with mode 0600 via a temp file + rename, leaving no temp behind",
    async () => {
      const store = createEncryptedFileStore({
        path: file,
        key: await randomBytes(32),
        serverUrl: SERVER,
      });
      // A pre-existing, wider file is replaced, not rewritten in place.
      await writeFile(file, "old");
      await chmod(file, 0o644);
      await store.save("a@b.co", session());
      await store.save("a@b.co", session({ syncToken: "second" }));
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(await readdir(dir)).toEqual(["session.enc"]);
      expect((await store.load("a@b.co"))?.syncToken).toBe("second");
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses to load a session file readable by group or others",
    async () => {
      const store = createEncryptedFileStore({
        path: file,
        key: await randomBytes(32),
        serverUrl: SERVER,
      });
      await store.save("a@b.co", session());
      await chmod(file, 0o640);
      await expect(store.load("a@b.co")).rejects.toThrow(/permissions.*0600/);
      await chmod(file, 0o604);
      await expect(store.load("a@b.co")).rejects.toThrow(/permissions.*0600/);
    },
  );

  describe("rejects a session it cannot authenticate", () => {
    const UNAUTH = /cannot be decrypted.*log in again/;

    async function saved() {
      const key = await randomBytes(32);
      const store = createEncryptedFileStore({ path: file, key, serverUrl: SERVER });
      await store.save("a@b.co", session());
      return { key, store };
    }

    it("when the ciphertext was tampered with", async () => {
      const { store } = await saved();
      const env = JSON.parse(await readFile(file, "utf8"));
      const ct = Buffer.from(env.ct, "base64");
      ct[0] = (ct[0] ?? 0) ^ 0x01;
      env.ct = ct.toString("base64");
      await writeFile(file, JSON.stringify(env), { mode: 0o600 });
      await expect(store.load("a@b.co")).rejects.toThrow(UNAUTH);
    });

    it("when it belongs to another account (AAD binds the email)", async () => {
      const { store } = await saved();
      await expect(store.load("other@b.co")).rejects.toThrow(UNAUTH);
    });

    // The server must stay up (not ready) so an operator can log in again and
    // overwrite the file, instead of crash-looping on startup.
    it("as a re-login-required error", async () => {
      const { store } = await saved();
      await expect(store.load("other@b.co")).rejects.toBeInstanceOf(ReloginRequiredError);
    });

    it("when it belongs to another server (AAD binds the server URL)", async () => {
      const { key } = await saved();
      const other = createEncryptedFileStore({
        path: file,
        key,
        serverUrl: "https://notes.example.org",
      });
      await expect(other.load("a@b.co")).rejects.toThrow(UNAUTH);
    });

    it("when the key is wrong", async () => {
      await saved();
      const other = createEncryptedFileStore({
        path: file,
        key: await randomBytes(32),
        serverUrl: SERVER,
      });
      await expect(other.load("a@b.co")).rejects.toThrow(UNAUTH);
    });

    it("when the envelope is malformed or has an unknown version", async () => {
      const { store } = await saved();
      const env = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...env, v: 99 }), { mode: 0o600 });
      await expect(store.load("a@b.co")).rejects.toThrow(/unsupported|malformed/);
      await writeFile(file, "{not json", { mode: 0o600 });
      await expect(store.load("a@b.co")).rejects.toThrow(/malformed/);
    });
  });

  it("rotates keys: decrypts with the old key, then re-encrypts with the new one", async () => {
    const oldKey = await randomBytes(32);
    const newKey = await randomBytes(32);
    await createEncryptedFileStore({ path: file, key: oldKey, serverUrl: SERVER }).save(
      "a@b.co",
      session(),
    );

    const rotating = createEncryptedFileStore({
      path: file,
      key: newKey,
      oldKey,
      serverUrl: SERVER,
    });
    expect(await rotating.load("a@b.co")).toEqual(session());

    const newOnly = createEncryptedFileStore({ path: file, key: newKey, serverUrl: SERVER });
    expect(await newOnly.load("a@b.co")).toEqual(session());
    const oldOnly = createEncryptedFileStore({ path: file, key: oldKey, serverUrl: SERVER });
    await expect(oldOnly.load("a@b.co")).rejects.toThrow(/cannot be decrypted/);
  });

  it("deletes the session file, reporting whether one existed", async () => {
    const store = createEncryptedFileStore({
      path: file,
      key: await randomBytes(32),
      serverUrl: SERVER,
    });
    await store.save("a@b.co", session());
    expect(await store.delete("a@b.co")).toBe(true);
    expect(await store.load("a@b.co")).toBeNull();
    expect(await store.delete("a@b.co")).toBe(false);
  });

  it("refuses to save a session for another account or server than it is bound to", async () => {
    const store = createEncryptedFileStore({
      path: file,
      key: await randomBytes(32),
      serverUrl: SERVER,
    });
    await expect(
      store.save("a@b.co", session({ serverUrl: "https://notes.example.org" })),
    ).rejects.toThrow(/server/);
    await expect(store.save("other@b.co", session())).rejects.toThrow(/account/);
    expect(await store.load("a@b.co")).toBeNull();
  });
});

describe("readStoreKeyFile", () => {
  it("accepts 32 raw bytes, or base64 / hex text with a trailing newline", async () => {
    const key = Buffer.from(await randomBytes(32));
    const raw = join(dir, "raw.key");
    const b64 = join(dir, "b64.key");
    const hex = join(dir, "hex.key");
    await writeFile(raw, key);
    await writeFile(b64, key.toString("base64") + "\n");
    await writeFile(hex, key.toString("hex") + "\n");
    for (const p of [raw, b64, hex]) {
      expect(Buffer.from(await readStoreKeyFile(p))).toEqual(key);
    }
  });

  it("rejects a key that is not exactly 32 bytes, without echoing it", async () => {
    const short = join(dir, "short.key");
    await writeFile(short, "c2hvcnQta2V5\n");
    const err = await readStoreKeyFile(short).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/32 bytes/);
    expect((err as Error).message).not.toContain("c2hvcnQta2V5");
  });

  it("reports a missing key file by path", async () => {
    await expect(readStoreKeyFile(join(dir, "nope.key"))).rejects.toThrow(/nope\.key/);
  });
});
