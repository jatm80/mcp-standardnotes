import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { SCOPES, type Scope } from "./scopes.js";

export interface TokenEntry {
  /** Client name used in audit logs (e.g. "hermes"). Not a secret. */
  id: string;
  /** Lowercase hex SHA-256 of the bearer token. The token itself is never stored. */
  sha256: string;
  scopes: Scope[];
}

const entrySchema = z
  .object({
    id: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,64}$/, "id must be 1-64 chars of [A-Za-z0-9._-]"),
    sha256: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/, "sha256 must be 64 hex characters")
      .transform((s) => s.toLowerCase()),
    scopes: z.array(z.enum(SCOPES as [Scope, ...Scope[]])).min(1),
  })
  .strict();

const fileSchema = z
  .array(entrySchema)
  .min(1, "at least one token entry is required")
  .superRefine((entries, ctx) => {
    const ids = new Set<string>();
    const hashes = new Set<string>();
    for (const e of entries) {
      if (ids.has(e.id)) ctx.addIssue({ code: "custom", message: `duplicate id "${e.id}"` });
      if (hashes.has(e.sha256)) {
        ctx.addIssue({ code: "custom", message: `duplicate sha256 (id "${e.id}")` });
      }
      ids.add(e.id);
      hashes.add(e.sha256);
    }
  });

export function parseTokens(input: unknown): TokenEntry[] {
  const res = fileSchema.safeParse(input);
  if (!res.success) {
    const detail = res.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid auth tokens file: ${detail}`);
  }
  return res.data;
}

export function loadTokensFile(path: string): TokenEntry[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "unknown error";
    throw new Error(`Cannot read MCP_AUTH_TOKENS_FILE ${path} (${code})`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    // JSON.parse messages quote the offending input; keep it out of logs.
    throw new Error(`MCP_AUTH_TOKENS_FILE ${path} is not valid JSON`);
  }
  return parseTokens(json);
}

/** 32 random bytes, base64url-encoded, is 43 characters. */
export const MIN_TOKEN_LENGTH = 43;

function sha256(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function generateToken(): { token: string; sha256: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, sha256: sha256(token).toString("hex") };
}

const BEARER_RE = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i;

/**
 * Resolves an `Authorization` header to its token entry. Hashes are compared
 * in constant time, and every entry is checked so the time taken does not
 * depend on which entry (if any) matched.
 */
export function authenticate(
  entries: readonly TokenEntry[],
  header: string | undefined,
): TokenEntry | undefined {
  const token = header?.match(BEARER_RE)?.[1];
  if (!token || token.length < MIN_TOKEN_LENGTH) return undefined;
  const presented = sha256(token);
  let match: TokenEntry | undefined;
  for (const entry of entries) {
    if (timingSafeEqual(presented, Buffer.from(entry.sha256, "hex"))) {
      match ??= entry;
    }
  }
  return match;
}
