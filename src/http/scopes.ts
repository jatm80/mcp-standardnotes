import type { Policy } from "../security/policy.js";

/**
 * Pseudo-tool name for `notes_delete` with `permanent: true`. It never shows up
 * as a tool of its own; `notes_delete` is registered when either the trash or
 * the purge permission is granted, and its handler wrapper checks which one the
 * call needs.
 */
export const PERMANENT_DELETE = "notes_delete:permanent";

export const SCOPE_TOOLS = {
  "notes:read": ["notes_list", "notes_search", "notes_get", "notes_stats"],
  "notes:write": ["notes_create", "notes_create_many", "notes_update"],
  "notes:delete": ["notes_delete"],
  "notes:purge": [PERMANENT_DELETE],
  "tags:read": ["tags_list", "tags_get"],
  "tags:write": ["tags_create", "tags_update", "tags_attach", "tags_detach"],
  "tags:delete": ["tags_delete"],
  sync: ["sync"],
} as const satisfies Record<string, readonly string[]>;

export type Scope = keyof typeof SCOPE_TOOLS;

export const SCOPES = Object.keys(SCOPE_TOOLS) as Scope[];

const READ_ONLY_SCOPES: ReadonlySet<Scope> = new Set([
  "notes:read",
  "tags:read",
  "sync",
]);

/** Tools a token may use: the union of its scopes, capped by the policy. */
export function allowedTools(
  scopes: readonly Scope[],
  policy: Policy,
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const scope of scopes) {
    if (policy.readOnly && !READ_ONLY_SCOPES.has(scope)) continue;
    for (const tool of SCOPE_TOOLS[scope]) out.add(tool);
  }
  if (!policy.allowPermanentDelete) out.delete(PERMANENT_DELETE);
  if (!policy.allowTagDelete) out.delete("tags_delete");
  return out;
}
