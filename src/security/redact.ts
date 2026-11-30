// Keys are compared after normalisation (lowercase, `_` and `-` removed), so
// `access_token`, `accessToken` and `Access-Token` are the same key.
const SENSITIVE_KEYS = new Set([
  "password",
  "pw",
  "pwnonce",
  "mk",
  "ak",
  "authkey",
  "rootkey",
  "itemskey",
  "encitemkey",
  "serverpassword",
  "codeverifier",
  "codechallenge",
  "secret",
  "apikey",
  "authorization",
  "cookie",
  "jwt",
  // Decrypted note bodies: never belong in a log line.
  "content",
  "text",
]);
const SENSITIVE_PREFIXES = ["masterkey", "session", "mfa"];
const SENSITIVE_SUFFIXES = ["token", "password", "secret"];

function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[_-]/g, "");
  return (
    SENSITIVE_KEYS.has(k) ||
    SENSITIVE_PREFIXES.some((p) => k.startsWith(p)) ||
    SENSITIVE_SUFFIXES.some((s) => k.endsWith(s))
  );
}

const BEARER_RE = /\b(Bearer)\s+[^\s"',;]+/gi;
// JWTs always start with a base64url-encoded `{"` header ("eyJ"), which keeps
// ordinary dotted names (hostnames, file names) out of the match.
const JWT_RE = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g;
// Standard Notes encrypted payloads: 004:<nonce>:<ciphertext>:<aad>[:…].
const PROTOCOL_STRING_RE = /\b00[1-4]:[^\s"',]+/g;
const LONG_TOKEN_RE = /[A-Za-z0-9+/_-]{32,}={0,2}/g;
const EMAIL_RE =
  /\b([A-Za-z0-9])[A-Za-z0-9._%+-]*@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function maskLongToken(match: string): string {
  return UUID_RE.test(match) ? match : "[REDACTED]";
}

export function redactString(s: string): string {
  return s
    .replace(BEARER_RE, "$1 [REDACTED]")
    .replace(JWT_RE, "[REDACTED]")
    .replace(PROTOCOL_STRING_RE, "[REDACTED]")
    .replace(EMAIL_RE, "$1***@$2")
    .replace(LONG_TOKEN_RE, maskLongToken);
}

const MAX_DEPTH = 8;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "[depth-limit]";
  if (value === null || value === undefined) return value;

  if (typeof value === "string") return redactString(value);

  if (typeof value !== "object") return value;

  if (Array.isArray(value)) {
    return value.map((v) => redact(v, depth + 1));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = redact(v, depth + 1);
    }
  }
  return out;
}
