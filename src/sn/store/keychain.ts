import { parseStoredSession, type CredentialStore } from "./types.js";

/** The subset of keytar this project uses. */
export interface KeytarLike {
  getPassword(service: string, account: string): Promise<string | null>;
  setPassword(service: string, account: string, password: string): Promise<void>;
  deletePassword(service: string, account: string): Promise<boolean>;
  findCredentials(
    service: string,
  ): Promise<Array<{ account: string; password: string }>>;
}

export interface KeychainStoreOptions {
  service: string;
  loadKeytar?: () => Promise<KeytarLike>;
}

/**
 * keytar is an optional native dependency (it needs libsecret/D-Bus, absent
 * from minimal containers), so it is only loaded when the keychain store is
 * actually used.
 */
export async function loadKeytar(
  importer: () => Promise<{ default: KeytarLike }> = () => import("keytar"),
): Promise<KeytarLike> {
  try {
    return (await importer()).default;
  } catch (err) {
    throw new Error(
      "SN_CREDENTIAL_STORE=keychain needs the optional 'keytar' module (and " +
        "libsecret/D-Bus on Linux), which could not be loaded: " +
        (err instanceof Error ? err.message : String(err)) +
        ". Install it (`npm install keytar`) or set " +
        "SN_CREDENTIAL_STORE=encrypted-file with SN_STORE_KEY_FILE and SN_STORE_FILE.",
      { cause: err },
    );
  }
}

export function createKeychainStore(opts: KeychainStoreOptions): CredentialStore {
  const keytar = opts.loadKeytar ?? loadKeytar;
  return {
    description: "OS keychain",

    async ready() {
      await keytar();
    },

    async load(email) {
      const raw = await (await keytar()).getPassword(opts.service, email);
      return raw ? parseStoredSession(raw) : null;
    },

    async save(email, session) {
      await (await keytar()).setPassword(opts.service, email, JSON.stringify(session));
    },

    async delete(email) {
      return (await keytar()).deletePassword(opts.service, email);
    },
  };
}
