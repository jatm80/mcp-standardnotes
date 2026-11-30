import { describe, expect, it } from "vitest";
import { loadPolicy } from "../security/policy.js";
import { PERMANENT_DELETE, allowedTools } from "./scopes.js";

const sorted = (s: ReadonlySet<string>) => [...s].sort();

describe("allowedTools", () => {
  const open = loadPolicy({ SN_ALLOW_PERMANENT_DELETE: "true" });

  it.each([
    ["notes:read", ["notes_get", "notes_list", "notes_search", "notes_stats"]],
    ["notes:write", ["notes_create", "notes_create_many", "notes_update"]],
    ["notes:delete", ["notes_delete"]],
    ["notes:purge", [PERMANENT_DELETE]],
    ["tags:read", ["tags_get", "tags_list"]],
    ["tags:write", ["tags_attach", "tags_create", "tags_detach", "tags_update"]],
    ["tags:delete", ["tags_delete"]],
    ["sync", ["sync"]],
  ] as const)("maps %s to its tools", (scope, tools) => {
    expect(sorted(allowedTools([scope], open))).toEqual([...tools].sort());
  });

  it("unions several scopes", () => {
    expect(sorted(allowedTools(["sync", "tags:read"], open))).toEqual([
      "sync",
      "tags_get",
      "tags_list",
    ]);
  });

  it("drops permanent delete unless SN_ALLOW_PERMANENT_DELETE is set", () => {
    const set = allowedTools(["notes:delete", "notes:purge"], loadPolicy({}));
    expect(sorted(set)).toEqual(["notes_delete"]);
  });

  it("caps every token at read tools under SN_READ_ONLY", () => {
    const all = [
      "notes:read",
      "notes:write",
      "notes:delete",
      "notes:purge",
      "tags:read",
      "tags:write",
      "tags:delete",
      "sync",
    ] as const;
    const policy = loadPolicy({
      SN_READ_ONLY: "true",
      SN_ALLOW_PERMANENT_DELETE: "true",
    });
    expect(sorted(allowedTools(all, policy))).toEqual([
      "notes_get",
      "notes_list",
      "notes_search",
      "notes_stats",
      "sync",
      "tags_get",
      "tags_list",
    ]);
  });

  it("drops tags_delete when SN_ALLOW_TAG_DELETE=false", () => {
    const policy = loadPolicy({ SN_ALLOW_TAG_DELETE: "false" });
    expect(sorted(allowedTools(["tags:delete"], policy))).toEqual([]);
  });
});
