import { resolveServerUrl } from "../serverUrl.js";
import { createEncryptedFileStore, readStoreKeyFile } from "./encryptedFile.js";
import { createKeychainStore } from "./keychain.js";
import type { CredentialStore } from "./types.js";

export type { CredentialStore, StoredSession } from "./types.js";

type Env = Record<string, string | undefined>;

export type CredentialStoreKind = "keychain" | "encrypted-file";

function str(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v === undefined || v === "" ? undefined : v;
}

function required(env: Env, name: string): string {
  const v = str(env, name);
  if (!v) {
    throw new Error(`${name} is required when SN_CREDENTIAL_STORE=encrypted-file`);
  }
  return v;
}

export function credentialStoreKind(env: Env): CredentialStoreKind {
  const raw = str(env, "SN_CREDENTIAL_STORE");
  if (raw === undefined) return "keychain";
  const v = raw.toLowerCase();
  if (v === "keychain" || v === "encrypted-file") return v;
  throw new Error(
    `SN_CREDENTIAL_STORE must be "keychain" or "encrypted-file" (got "${raw}")`,
  );
}

/** Builds the store chosen by SN_CREDENTIAL_STORE (default: keychain). */
export async function openCredentialStore(env: Env): Promise<CredentialStore> {
  if (credentialStoreKind(env) === "keychain") {
    return createKeychainStore({
      service: env.KEYCHAIN_SERVICE ?? "mcp-standardnotes",
    });
  }
  const path = required(env, "SN_STORE_FILE");
  const keyFile = required(env, "SN_STORE_KEY_FILE");
  const oldKeyFile = str(env, "SN_STORE_OLD_KEY_FILE");
  return createEncryptedFileStore({
    path,
    key: await readStoreKeyFile(keyFile),
    oldKey: oldKeyFile ? await readStoreKeyFile(oldKeyFile) : undefined,
    serverUrl: resolveServerUrl(env),
  });
}
