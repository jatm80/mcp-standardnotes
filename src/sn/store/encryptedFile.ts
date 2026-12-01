import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  bytesToString,
  fromBase64,
  fromHex,
  randomBytes,
  stringToBytes,
  toBase64,
  xchachaDecrypt,
  xchachaEncrypt,
} from "../crypto.js";
import { z } from "zod";
import { logger } from "../../security/logger.js";
import { isSameServerUrl } from "../serverUrl.js";
import { ReloginRequiredError } from "../errors.js";
import { parseStoredSession, type CredentialStore, type StoredSession } from "./types.js";

const FORMAT_VERSION = 1;
const NONCE_BYTES = 24; // crypto_aead_xchacha20poly1305_ietf_NPUBBYTES
const KEY_BYTES = 32; // crypto_aead_xchacha20poly1305_ietf_KEYBYTES

/**
 * Reads a 32-byte store key: raw bytes, or base64 / hex text (e.g. from
 * `openssl rand -base64 32`, surrounding whitespace ignored). Error messages
 * never include the file's content.
 */
export async function readStoreKeyFile(path: string): Promise<Uint8Array> {
  let buf: Buffer;
  try {
    buf = await readFile(path);
  } catch (err) {
    throw new Error(
      `Cannot read store key file ${path}: ${(err as NodeJS.ErrnoException).code ?? "error"}`,
    );
  }
  try {
    if (buf.length === KEY_BYTES) return new Uint8Array(buf);
    const text = buf.toString("utf8").trim();
    if (/^[0-9a-f]{64}$/i.test(text)) return await fromHex(text);
    if (/^[A-Za-z0-9+/]{43}=$/.test(text)) return await fromBase64(text);
    throw new Error(
      `Store key file ${path} must hold exactly ${KEY_BYTES} bytes (raw, base64 or hex).`,
    );
  } finally {
    buf.fill(0);
  }
}

export interface EncryptedFileStoreOptions {
  /** Path of the encrypted session file. */
  path: string;
  /** 32-byte key used to encrypt (and first tried to decrypt). */
  key: Uint8Array;
  /**
   * Previous key during a rotation: still accepted for decryption, and a
   * session it opens is re-encrypted with `key` straight away.
   */
  oldKey?: Uint8Array;
  /** The configured (canonical) SN server URL; bound into the AAD. */
  serverUrl: string;
}

interface Envelope {
  v: number;
  nonce: string;
  ct: string;
}

const envelopeSchema = z.object({
  v: z.number().int(),
  nonce: z.string().min(1),
  ct: z.string().min(1),
});

function parseEnvelope(path: string, raw: string): Envelope {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    json = undefined;
  }
  const parsed = envelopeSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`Session file ${path} is malformed; log in again.`);
  }
  if (parsed.data.v !== FORMAT_VERSION) {
    throw new Error(
      `Session file ${path} uses unsupported format version ${parsed.data.v}; log in again.`,
    );
  }
  return parsed.data;
}

/** Null when authentication fails (wrong key, wrong AAD or tampering). */
async function tryDecrypt(
  env: Envelope,
  additional: Uint8Array,
  key: Uint8Array,
): Promise<Uint8Array | null> {
  try {
    const nonce = await fromBase64(env.nonce);
    if (nonce.length !== NONCE_BYTES) return null;
    return await xchachaDecrypt(await fromBase64(env.ct), additional, nonce, key);
  } catch {
    return null;
  }
}

/**
 * Binds the ciphertext to the format version, account and server: a file
 * copied to another account or deployment fails authentication.
 */
function aad(email: string, serverUrl: string): Promise<Uint8Array> {
  return stringToBytes(
    JSON.stringify({ v: FORMAT_VERSION, email, serverUrl }),
  );
}

/**
 * Reads the session file, refusing anything but a regular file that only its
 * owner can access. Checks the opened descriptor, so the file cannot be
 * swapped between the check and the read; symlinks are not followed.
 */
async function readPrivateFile(path: string): Promise<string | null> {
  let fh;
  try {
    fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`Session file ${path} is not a regular file; refusing to load it.`);
    }
    // POSIX modes are meaningless on Windows.
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      throw new Error(
        `Session file ${path} has permissions ${(st.mode & 0o777).toString(8)}; ` +
          "refusing to load it. Restrict it to 0600 (chmod 600) or log in again.",
      );
    }
    return await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
}

/**
 * Write-to-temp, fsync, rename: a crash leaves either the old or the new
 * session on disk, never a torn file. The temp file is created 0600 and
 * exclusively, so nothing else can open it first.
 */
async function atomicWrite(path: string, data: string): Promise<void> {
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  const fh = await open(tmp, "wx", 0o600);
  try {
    await fh.writeFile(data, "utf8");
    await fh.sync();
  } catch (err) {
    await fh.close();
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
  await fh.close();
  try {
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
  await syncDir(dir);
}

/** Makes the rename itself durable. Not supported everywhere (e.g. Windows). */
async function syncDir(dir: string): Promise<void> {
  try {
    const dh = await open(dir, "r");
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
  } catch {
    // Best effort: the data file itself is already fsynced.
  }
}

export function createEncryptedFileStore(
  opts: EncryptedFileStoreOptions,
): CredentialStore {
  const write = async (email: string, session: StoredSession): Promise<void> => {
    if (session.email !== email) {
      throw new Error("Refusing to store a session under another account's name.");
    }
    if (!isSameServerUrl(session.serverUrl, opts.serverUrl)) {
      throw new Error("Refusing to store a session for a server other than SN_SERVER_URL.");
    }
    const nonce = await randomBytes(NONCE_BYTES);
    const ct = await xchachaEncrypt(
      await stringToBytes(JSON.stringify(session)),
      await aad(email, opts.serverUrl),
      nonce,
      opts.key,
    );
    const env: Envelope = {
      v: FORMAT_VERSION,
      nonce: await toBase64(nonce),
      ct: await toBase64(ct),
    };
    await atomicWrite(opts.path, JSON.stringify(env));
  };

  return {
    description: `encrypted file ${opts.path}`,

    // The key file was read and checked when the store was opened.
    async ready() {},

    async load(email) {
      const raw = await readPrivateFile(opts.path);
      if (raw === null) return null;
      const env = parseEnvelope(opts.path, raw);
      const additional = await aad(email, opts.serverUrl);
      let pt = await tryDecrypt(env, additional, opts.key);
      let rotated = false;
      if (!pt && opts.oldKey) {
        pt = await tryDecrypt(env, additional, opts.oldKey);
        rotated = pt !== null;
      }
      if (!pt) {
        // Still refused, but recoverable: a new login overwrites the file.
        throw new ReloginRequiredError(
          `Session file ${opts.path} cannot be decrypted: wrong SN_STORE_KEY_FILE, ` +
            "a tampered file, or a session for another account or server. " +
            "Check the key or log in again.",
        );
      }
      const session = parseStoredSession(bytesToString(pt));
      if (rotated) {
        await write(email, session);
        logger.info("Session file re-encrypted with the new store key", {
          path: opts.path,
        });
      }
      return session;
    },

    save: write,

    // One session per file: the file is removed whichever account it holds.
    async delete() {
      try {
        await unlink(opts.path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw err;
      }
      await syncDir(dirname(opts.path));
      return true;
    },
  };
}
