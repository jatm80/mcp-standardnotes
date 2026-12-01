import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Non-interactive login against mocked SN endpoints, writing to a real
// encrypted-file store in a temp dir. Keys are generated per run.

const { getLoginParamsMock, loginMock, syncMock, deriveRootKeyMock } = vi.hoisted(() => ({
  getLoginParamsMock: vi.fn(),
  loginMock: vi.fn(),
  syncMock: vi.fn(),
  deriveRootKeyMock: vi.fn(),
}));

vi.mock("../sn/http.js", async () => {
  const actual = await vi.importActual<typeof import("../sn/http.js")>("../sn/http.js");
  return {
    ...actual,
    getLoginParams: getLoginParamsMock,
    login: loginMock,
    sync: syncMock,
  };
});

vi.mock("../sn/protocol004.js", async () => {
  const actual =
    await vi.importActual<typeof import("../sn/protocol004.js")>("../sn/protocol004.js");
  return {
    ...actual,
    deriveRootKey: deriveRootKeyMock,
    decryptItemsKey: vi.fn(async (item: { uuid: string }) => ({
      uuid: item.uuid,
      itemsKey: new Uint8Array(32),
      version: "004",
    })),
  };
});

import { SnApiError } from "../sn/http.js";
import { randomBytes } from "../sn/crypto.js";
import { loadSession } from "../sn/session.js";
import { nonInteractiveLogin } from "./loginHeadless.js";

const ITEMS_KEY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const saved = { ...process.env };
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sn-login-headless-"));
  const keyFile = join(dir, "store.key");
  await writeFile(keyFile, Buffer.from(await randomBytes(32)).toString("base64"));
  await writeFile(join(dir, "password"), "correct horse battery staple\n");
  process.env.SN_EMAIL = "a@b.co";
  delete process.env.SN_SERVER_URL;
  process.env.SN_CREDENTIAL_STORE = "encrypted-file";
  process.env.SN_STORE_FILE = join(dir, "session.enc");
  process.env.SN_STORE_KEY_FILE = keyFile;
  process.env.SN_PASSWORD_FILE = join(dir, "password");
  delete process.env.SN_MFA_CODE_FILE;

  getLoginParamsMock.mockReset().mockResolvedValue({
    identifier: "a@b.co",
    pw_nonce: "n",
    version: "004",
  });
  loginMock.mockReset().mockResolvedValue({
    session: {
      access_token: "acc",
      refresh_token: "ref",
      access_expiration: 0,
      refresh_expiration: 0,
    },
    key_params: { version: "004", identifier: "a@b.co", pw_nonce: "n" },
    user: { uuid: "u", email: "a@b.co" },
  });
  syncMock.mockReset().mockResolvedValue({
    retrieved_items: [
      {
        uuid: ITEMS_KEY,
        content_type: "SN|ItemsKey",
        content: "",
        enc_item_key: "",
        created_at: "",
        updated_at: "",
        created_at_timestamp: 0,
        updated_at_timestamp: 0,
        deleted: false,
      },
    ],
    saved_items: [],
    conflicts: [],
    sync_token: "t",
  });
  deriveRootKeyMock.mockReset().mockImplementation(async (_pw: string, keyParams: unknown) => ({
    masterKey: new Uint8Array(32).fill(7),
    serverPassword: "derived-server-password",
    keyParams,
  }));
});

afterEach(async () => {
  process.env = { ...saved };
  await rm(dir, { recursive: true, force: true });
});

const noStdin = () => Promise.reject(new Error("stdin must not be read"));

describe("nonInteractiveLogin", () => {
  it("fails before contacting SN when the keychain store cannot load keytar", async () => {
    process.env.SN_CREDENTIAL_STORE = "keychain";
    vi.doMock("keytar", () => {
      throw new Error("libsecret-1.so.0: cannot open shared object file");
    });
    try {
      await expect(nonInteractiveLogin({ readStdinLine: noStdin })).rejects.toThrow(
        /SN_CREDENTIAL_STORE=encrypted-file/,
      );
      expect(getLoginParamsMock).not.toHaveBeenCalled();
      expect(loginMock).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("keytar");
    }
  });

  it("reads the password from SN_PASSWORD_FILE and stores the session in the selected store", async () => {
    const result = await nonInteractiveLogin({ readStdinLine: noStdin });

    expect(result.store).toMatch(/encrypted file/);
    // Trailing newline from `echo pw > file` is not part of the password.
    expect(deriveRootKeyMock.mock.calls[0]?.[0]).toBe("correct horse battery staple");
    // SN receives the derived server password, never the account password.
    expect(loginMock.mock.calls[0]?.[2]).toBe("derived-server-password");
    const stored = await loadSession("a@b.co");
    expect(stored?.sessionPayload).toEqual({ access_token: "acc", refresh_token: "ref" });
  });

  function requireMfa() {
    getLoginParamsMock.mockReset();
    getLoginParamsMock.mockRejectedValueOnce(
      new SnApiError("2FA required", "mfa-required", 401, { mfa_key: "mfa_k" }),
    );
    getLoginParamsMock.mockResolvedValueOnce({ identifier: "a@b.co", pw_nonce: "n", version: "004" });
  }

  it("takes the MFA code from SN_MFA_CODE_FILE when the server asks for one", async () => {
    requireMfa();
    await writeFile(join(dir, "mfa"), "123456\n");
    process.env.SN_MFA_CODE_FILE = join(dir, "mfa");

    await nonInteractiveLogin({ readStdinLine: noStdin });

    expect(getLoginParamsMock.mock.calls[1]?.[3]).toEqual({ mfa_k: "123456" });
  });

  it("falls back to one line of stdin for the MFA code", async () => {
    requireMfa();
    const readStdinLine = vi.fn(async () => "654321");

    await nonInteractiveLogin({ readStdinLine });

    expect(readStdinLine).toHaveBeenCalledTimes(1);
    expect(getLoginParamsMock.mock.calls[1]?.[3]).toEqual({ mfa_k: "654321" });
  });

  it.each([
    ["SN_EMAIL", () => delete process.env.SN_EMAIL, /SN_EMAIL is required/],
    ["SN_PASSWORD_FILE", () => delete process.env.SN_PASSWORD_FILE, /SN_PASSWORD_FILE is required/],
    ["an unreadable password file", () => (process.env.SN_PASSWORD_FILE = join(dir, "nope")), /Cannot read SN_PASSWORD_FILE/],
    ["an empty password file", () => writeFile(join(dir, "password"), "\n"), /SN_PASSWORD_FILE is empty/],
    ["a misconfigured store", () => delete process.env.SN_STORE_KEY_FILE, /SN_STORE_KEY_FILE/],
  ])("fails on %s without contacting Standard Notes", async (_name, breakIt, message) => {
    await breakIt();
    await expect(nonInteractiveLogin({ readStdinLine: noStdin })).rejects.toThrow(message);
    expect(getLoginParamsMock).not.toHaveBeenCalled();
    expect(loginMock).not.toHaveBeenCalled();
  });
});
