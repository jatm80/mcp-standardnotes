import { readFile } from "node:fs/promises";
import readline from "node:readline";
import { createClientFromLogin } from "../sn/client.js";
import { resolveServerUrl } from "../sn/serverUrl.js";
import { credentialStore } from "../sn/session.js";

export interface NonInteractiveLoginOptions {
  /** Reads one line from stdin; used for the MFA code when no file is set. */
  readStdinLine: () => Promise<string>;
}

function requiredEnv(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is required with --non-interactive`);
  return v;
}

/** File content minus one trailing line break (`echo pw > file`). The buffer
 * is wiped once the string is taken from it. */
async function readSecretFile(name: string, path: string): Promise<string> {
  let buf: Buffer;
  try {
    buf = await readFile(path);
  } catch (err) {
    throw new Error(
      `Cannot read ${name} (${path}): ${(err as NodeJS.ErrnoException).code ?? "error"}`,
    );
  }
  try {
    return buf.toString("utf8").replace(/\r?\n$/, "");
  } finally {
    buf.fill(0);
  }
}

/**
 * Headless login (`mcp-standardnotes-login --non-interactive`): password from
 * SN_PASSWORD_FILE, optional MFA code from SN_MFA_CODE_FILE or stdin, session
 * written to the store selected by SN_CREDENTIAL_STORE. The password only
 * lives in memory for the root-key derivation; the long-running server never
 * reads SN_PASSWORD_FILE.
 */
export async function nonInteractiveLogin(
  opts: NonInteractiveLoginOptions,
): Promise<{ email: string; serverUrl: string; store: string }> {
  const serverUrl = resolveServerUrl();
  const email = requiredEnv("SN_EMAIL");
  const passwordFile = requiredEnv("SN_PASSWORD_FILE");
  // Open the store first: a misconfigured store must not cost an SN auth
  // attempt (the server rate-limits them).
  const store = await credentialStore();
  await store.ready();

  let password = await readSecretFile("SN_PASSWORD_FILE", passwordFile);
  if (!password) throw new Error("SN_PASSWORD_FILE is empty");
  try {
    // Only consulted if the server asks for a second factor.
    const mfaCode = async (): Promise<string> => {
      const file = process.env.SN_MFA_CODE_FILE?.trim();
      return file
        ? readSecretFile("SN_MFA_CODE_FILE", file)
        : opts.readStdinLine();
    };
    await createClientFromLogin({ serverUrl, email }, password, mfaCode);
  } finally {
    password = "";
  }
  return { email, serverUrl, store: store.description };
}

/** Resolves with the first line of stdin ("" if stdin closes first). */
export function readStdinLine(): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    let done = false;
    const finish = (line: string): void => {
      if (done) return;
      done = true;
      rl.close();
      resolve(line.trim());
    };
    rl.once("line", finish);
    rl.once("close", () => finish(""));
  });
}
