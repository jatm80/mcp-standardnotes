type Env = Record<string, string | undefined>;

export type Transport = "stdio" | "http";

export function loadTransport(env: Env = process.env): Transport {
  const raw = env.MCP_TRANSPORT;
  if (raw === undefined || raw.trim() === "") return "stdio";
  const v = raw.trim().toLowerCase();
  if (v === "stdio" || v === "http") return v;
  throw new Error(`MCP_TRANSPORT must be "stdio" or "http" (got "${raw}")`);
}

export interface HttpConfig {
  host: string;
  port: number;
  tokensFile: string;
  /**
   * Accepted `Host` header values (DNS-rebinding protection). Unset means
   * localhost, 127.0.0.1 and [::1] at the port actually bound.
   */
  allowedHosts?: string[];
  /** Accepted `Origin` header values; requests without Origin are allowed. */
  allowedOrigins: string[];
  maxBodyBytes: number;
  rateLimitPerMin: number;
  maxConcurrent: number;
}

function str(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v === undefined || v === "" ? undefined : v;
}

function int(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = str(env, name);
  if (raw === undefined) return fallback;
  // Strict digits only: "8080abc", "1e6" or "12.5" must not be half-parsed.
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(
      `${name} must be an integer between ${min} and ${max} (got "${env[name]}")`,
    );
  }
  return n;
}

function list(env: Env, name: string): string[] | undefined {
  const raw = str(env, name);
  if (raw === undefined) return undefined;
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== "");
}

function hostList(env: Env): string[] | undefined {
  const hosts = list(env, "MCP_ALLOWED_HOSTS");
  for (const h of hosts ?? []) {
    // host or host:port, IPv6 in brackets; no wildcards or schemes.
    if (!/^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d{1,5})?$/.test(h)) {
      throw new Error(
        `MCP_ALLOWED_HOSTS entries must be host or host:port (got "${h}")`,
      );
    }
  }
  return hosts;
}

function originList(env: Env): string[] {
  const origins = list(env, "MCP_ALLOWED_ORIGINS") ?? [];
  for (const o of origins) {
    let ok = false;
    try {
      const u = new URL(o);
      ok = (u.protocol === "https:" || u.protocol === "http:") && u.origin === o;
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new Error(
        `MCP_ALLOWED_ORIGINS entries must be origins like https://host[:port] (got "${o}")`,
      );
    }
  }
  return origins;
}

export function loadHttpConfig(env: Env = process.env): HttpConfig {
  const tokensFile = str(env, "MCP_AUTH_TOKENS_FILE");
  if (!tokensFile) {
    throw new Error(
      "MCP_AUTH_TOKENS_FILE is required when MCP_TRANSPORT=http " +
        "(generate entries with `mcp-standardnotes-token`).",
    );
  }
  const host = str(env, "MCP_HTTP_HOST") ?? "127.0.0.1";
  if (!/^[A-Za-z0-9.:-]+$/.test(host)) {
    throw new Error(
      `MCP_HTTP_HOST must be a bare hostname or IP address (got "${host}")`,
    );
  }
  const port = int(env, "MCP_HTTP_PORT", 8080, 0, 65535);
  return {
    host,
    port,
    tokensFile,
    allowedHosts: hostList(env),
    allowedOrigins: originList(env),
    maxBodyBytes: int(env, "MCP_HTTP_MAX_BODY_BYTES", 12 * 1024 * 1024, 1),
    rateLimitPerMin: int(env, "MCP_RATE_LIMIT_PER_MIN", 120, 1),
    // SN work is serialised inside the shared client (one sync/write at a
    // time, single-flight refresh), so extra slots only let requests queue
    // there instead of being turned away with 503. Kept small: each slot can
    // buffer a full request body.
    maxConcurrent: int(env, "MCP_HTTP_MAX_CONCURRENT", 4, 1),
  };
}
