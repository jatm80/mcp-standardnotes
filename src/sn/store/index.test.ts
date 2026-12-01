import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "../crypto.js";
import { openCredentialStore } from "./index.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sn-store-select-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("openCredentialStore", () => {
  it("defaults to the OS keychain (today's behaviour)", async () => {
    expect((await openCredentialStore({})).description).toBe("OS keychain");
    expect(
      (await openCredentialStore({ SN_CREDENTIAL_STORE: " Keychain " })).description,
    ).toBe("OS keychain");
  });

  it("rejects an unknown store name", async () => {
    await expect(openCredentialStore({ SN_CREDENTIAL_STORE: "plaintext" })).rejects.toThrow(
      /SN_CREDENTIAL_STORE must be "keychain" or "encrypted-file"/,
    );
  });

  it("requires SN_STORE_KEY_FILE and SN_STORE_FILE for the encrypted-file store", async () => {
    await expect(
      openCredentialStore({ SN_CREDENTIAL_STORE: "encrypted-file", SN_STORE_FILE: "/x" }),
    ).rejects.toThrow(/SN_STORE_KEY_FILE/);
    await expect(
      openCredentialStore({ SN_CREDENTIAL_STORE: "encrypted-file", SN_STORE_KEY_FILE: "/x" }),
    ).rejects.toThrow(/SN_STORE_FILE/);
  });

  it("opens the encrypted-file store bound to the configured server, with rotation", async () => {
    const keyFile = join(dir, "new.key");
    const oldKeyFile = join(dir, "old.key");
    await writeFile(keyFile, Buffer.from(await randomBytes(32)).toString("base64"));
    await writeFile(oldKeyFile, Buffer.from(await randomBytes(32)).toString("base64"));
    const base = {
      SN_CREDENTIAL_STORE: "encrypted-file",
      SN_STORE_FILE: join(dir, "session.enc"),
      SN_SERVER_URL: "https://notes.example.org/",
      SN_ALLOWED_HOSTS: "notes.example.org",
    };
    const old = await openCredentialStore({ ...base, SN_STORE_KEY_FILE: oldKeyFile });
    expect(old.description).toMatch(/encrypted file/);
    const s = {
      serverUrl: "https://notes.example.org",
      email: "a@b.co",
      sessionPayload: { access_token: "a", refresh_token: "b" },
      masterKeyHex: "00".repeat(32),
      keyParams: {},
      savedAt: "now",
    };
    await old.save("a@b.co", s);

    const rotated = await openCredentialStore({
      ...base,
      SN_STORE_KEY_FILE: keyFile,
      SN_STORE_OLD_KEY_FILE: oldKeyFile,
    });
    expect(await rotated.load("a@b.co")).toEqual(s);
    const fresh = await openCredentialStore({ ...base, SN_STORE_KEY_FILE: keyFile });
    expect(await fresh.load("a@b.co")).toEqual(s);
  });
});
