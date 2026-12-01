import { openCredentialStore, type CredentialStore } from "./store/index.js";
import type { StoredSession } from "./store/types.js";

export type { StoredSession } from "./store/types.js";

/**
 * The store selected by SN_CREDENTIAL_STORE. Opened per call so key files
 * are read fresh and nothing about the selection is cached in memory.
 */
export function credentialStore(): Promise<CredentialStore> {
  return openCredentialStore(process.env);
}

export async function saveSession(
  email: string,
  session: StoredSession,
): Promise<void> {
  if (!email) throw new Error("email required");
  await (await credentialStore()).save(email, session);
}

export async function loadSession(
  email: string,
): Promise<StoredSession | null> {
  if (!email) throw new Error("email required");
  return (await credentialStore()).load(email);
}

export async function deleteSession(email: string): Promise<boolean> {
  if (!email) throw new Error("email required");
  return (await credentialStore()).delete(email);
}
