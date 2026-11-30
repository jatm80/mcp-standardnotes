const DEFAULT_SERVER_URL = "https://api.standardnotes.com";
const DEFAULT_ALLOWED_HOSTS = "api.standardnotes.com";

type Env = Record<string, string | undefined>;

function allowedHosts(env: Env): Set<string> {
  return new Set(
    (env.SN_ALLOWED_HOSTS ?? DEFAULT_ALLOWED_HOSTS)
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
}

function isLoopback(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  // WHATWG URL already canonicalises IPv4 literals (e.g. "127.1" →
  // "127.0.0.1"), so a dotted-quad check on 127/8 is sufficient.
  return /^127(\.\d{1,3}){3}$/.test(hostname);
}

function invalid(reason: string): Error {
  return new Error(`Invalid SN_SERVER_URL: ${reason}`);
}

export function resolveServerUrl(env: Env = process.env): string {
  const raw = env.SN_SERVER_URL ?? DEFAULT_SERVER_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid("not a valid URL");
  }
  if (url.username || url.password) {
    throw invalid("must not embed credentials");
  }
  // `URL` drops an empty "?" / "#", so check the raw string as well.
  if (url.search || raw.includes("?")) {
    throw invalid("must not contain a query string");
  }
  if (url.hash || raw.includes("#")) {
    throw invalid("must not contain a fragment");
  }
  const allowed = allowedHosts(env);
  // `host` includes a non-default port, `hostname` never does; an entry may
  // name either form.
  if (!allowed.has(url.hostname) && !allowed.has(url.host)) {
    throw invalid(
      `host "${url.host}" is not allowed. Add it to SN_ALLOWED_HOSTS ` +
        `(comma-separated) if this is your self-hosted server.`,
    );
  }
  const insecureLoopbackOk =
    url.protocol === "http:" &&
    env.SN_ALLOW_INSECURE_LOCALHOST === "true" &&
    isLoopback(url.hostname);
  if (url.protocol !== "https:" && !insecureLoopbackOk) {
    throw invalid(
      "must use https:// (plain http:// is only accepted for a loopback " +
        "host with SN_ALLOW_INSECURE_LOCALHOST=true)",
    );
  }
  return canonical(url);
}

// origin is already lowercased and drops default ports; keep any path
// prefix (self-hosted reverse proxies) minus trailing slashes so callers
// can append "/v1/..." safely.
function canonical(url: URL): string {
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/**
 * True when a URL persisted with a session points at the same server as the
 * (already validated) configured URL. Tolerates cosmetic differences such as
 * a trailing slash written by older versions.
 */
export function isSameServerUrl(stored: string, configured: string): boolean {
  try {
    const s = new URL(stored);
    if (s.username || s.password || s.search || s.hash) return false;
    return canonical(s) === configured;
  } catch {
    return false;
  }
}
