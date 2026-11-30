type Env = Record<string, string | undefined>;

/** Operator-controlled limits on what the MCP tools may do. */
export interface Policy {
  /** SN_READ_ONLY: only read tools are registered; write handlers refuse. */
  readOnly: boolean;
  /** SN_ALLOW_PERMANENT_DELETE: allow `notes_delete` with `permanent: true`. */
  allowPermanentDelete: boolean;
  /** SN_ALLOW_TAG_DELETE: allow `tags_delete` (tags have no trash state). */
  allowTagDelete: boolean;
  /** SN_HIDE_PROTECTED: drop protected notes from listings instead of masking. */
  hideProtected: boolean;
}

function flag(env: Env, name: string, fallback: boolean): boolean {
  const v = env[name];
  if (v === undefined || v.trim() === "") return fallback;
  const norm = v.trim().toLowerCase();
  if (["true", "1", "yes"].includes(norm)) return true;
  if (["false", "0", "no"].includes(norm)) return false;
  // A typo must not silently fall back (e.g. SN_READ_ONLY=ture → writable).
  throw new Error(`${name} must be true or false (got "${v}")`);
}

export function loadPolicy(env: Env = process.env): Policy {
  return {
    readOnly: flag(env, "SN_READ_ONLY", false),
    allowPermanentDelete: flag(env, "SN_ALLOW_PERMANENT_DELETE", false),
    allowTagDelete: flag(env, "SN_ALLOW_TAG_DELETE", true),
    hideProtected: flag(env, "SN_HIDE_PROTECTED", false),
  };
}

/** Defence in depth: write handlers call this even though SN_READ_ONLY
 * already keeps them out of the registered tool list. */
export function assertWritable(policy: Policy, tool: string): void {
  if (policy.readOnly) {
    throw new Error(
      `${tool} is unavailable: this server runs in read-only mode (SN_READ_ONLY=true).`,
    );
  }
}
