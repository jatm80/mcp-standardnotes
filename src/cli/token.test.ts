import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { authenticate, parseTokens } from "../http/tokens.js";
import { createTokenEntry } from "./token.js";

describe("createTokenEntry", () => {
  it("returns a fresh token and a tokens-file entry holding only its hash", () => {
    const { token, entry } = createTokenEntry([
      "--id",
      "hermes",
      "--scopes",
      "notes:read, sync",
    ]);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(entry).toEqual({
      id: "hermes",
      sha256: createHash("sha256").update(token).digest("hex"),
      scopes: ["notes:read", "sync"],
    });
    expect(JSON.stringify(entry)).not.toContain(token);
    expect(authenticate(parseTokens([entry]), `Bearer ${token}`)?.id).toBe(
      "hermes",
    );
  });

  it("accepts --id=x --scopes=y forms", () => {
    const { entry } = createTokenEntry(["--id=n8n", "--scopes=tags:read"]);
    expect(entry).toMatchObject({ id: "n8n", scopes: ["tags:read"] });
  });

  it.each([
    [[]],
    [["--id", "hermes"]],
    [["--scopes", "sync"]],
    [["--id", "hermes", "--scopes", "admin"]],
    [["--id", "bad id", "--scopes", "sync"]],
    [["--id", "a", "--scopes", "sync", "--other"]],
  ])("rejects %j with usage help", (argv) => {
    expect(() => createTokenEntry(argv)).toThrow(/Usage: mcp-standardnotes-token|Invalid/);
  });
});
