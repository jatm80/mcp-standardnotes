import { z } from "zod";

export interface StoredSession {
  serverUrl: string;
  email: string;
  sessionPayload: {
    access_token: string;
    refresh_token: string;
  };
  /** Hex-encoded 32-byte root master key. Required for local decryption on resume. */
  masterKeyHex: string;
  keyParams: unknown;
  /** Last sync_token from the server, used to incremental-sync on restart. */
  syncToken?: string | null;
  savedAt: string;
}

/** Where the SN session (tokens + root master key) is persisted. */
export interface CredentialStore {
  /** Human-readable name for CLI messages, e.g. "OS keychain". */
  readonly description: string;
  /**
   * Rejects if the backend cannot be used. Login calls it before
   * authenticating so a broken store does not cost a rate-limited SN login.
   */
  ready(): Promise<void>;
  load(email: string): Promise<StoredSession | null>;
  save(email: string, session: StoredSession): Promise<void>;
  /** True when a stored session was removed. */
  delete(email: string): Promise<boolean>;
}

const storedSessionSchema = z.object({
  serverUrl: z.string(),
  email: z.string(),
  sessionPayload: z.object({
    access_token: z.string(),
    refresh_token: z.string(),
  }),
  masterKeyHex: z.string(),
  keyParams: z.unknown(),
  syncToken: z.string().nullable().optional(),
  savedAt: z.string(),
});

/** Parses a persisted session blob; any shape problem reads as corruption. */
export function parseStoredSession(raw: string): StoredSession {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw corrupt();
  }
  const parsed = storedSessionSchema.safeParse(json);
  if (!parsed.success) throw corrupt();
  return parsed.data as StoredSession;
}

function corrupt(): Error {
  return new Error("Stored session is corrupt; run `npm run login` again.");
}
