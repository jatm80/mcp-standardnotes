import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  authenticate,
  generateToken,
  loadTokensFile,
  parseTokens,
} from "./tokens.js";

const HEX = "a".repeat(64);

describe("parseTokens", () => {
  it("accepts a valid list", () => {
    expect(
      parseTokens([
        { id: "hermes", sha256: HEX, scopes: ["notes:read", "sync"] },
        { id: "n8n", sha256: "B".repeat(64), scopes: ["tags:read"] },
      ]),
    ).toEqual([
      { id: "hermes", sha256: HEX, scopes: ["notes:read", "sync"] },
      { id: "n8n", sha256: "b".repeat(64), scopes: ["tags:read"] },
    ]);
  });

  it.each([
    ["an empty list", []],
    ["a non-array", { id: "x" }],
    ["a short hash", [{ id: "a", sha256: "ab", scopes: ["sync"] }]],
    ["a non-hex hash", [{ id: "a", sha256: "z".repeat(64), scopes: ["sync"] }]],
    ["an unknown scope", [{ id: "a", sha256: HEX, scopes: ["admin"] }]],
    ["no scopes", [{ id: "a", sha256: HEX, scopes: [] }]],
    ["an empty id", [{ id: "", sha256: HEX, scopes: ["sync"] }]],
    ["extra fields", [{ id: "a", sha256: HEX, scopes: ["sync"], token: "x" }]],
    [
      "duplicate ids",
      [
        { id: "a", sha256: HEX, scopes: ["sync"] },
        { id: "a", sha256: "b".repeat(64), scopes: ["sync"] },
      ],
    ],
    [
      "duplicate hashes",
      [
        { id: "a", sha256: HEX, scopes: ["sync"] },
        { id: "b", sha256: HEX, scopes: ["sync"] },
      ],
    ],
  ])("rejects %s", (_label, input) => {
    expect(() => parseTokens(input)).toThrow(/Invalid auth tokens file/);
  });
});

describe("loadTokensFile", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-sn-tokens-"));
  const file = (name: string, body: string) => {
    const p = join(dir, name);
    writeFileSync(p, body);
    return p;
  };

  it("reads and validates a JSON file", () => {
    const p = file("ok.json", JSON.stringify([{ id: "a", sha256: HEX, scopes: ["sync"] }]));
    expect(loadTokensFile(p)).toEqual([{ id: "a", sha256: HEX, scopes: ["sync"] }]);
  });

  it("names the file but not its content when JSON is malformed", () => {
    const p = file("bad.json", "not-json SECRETVALUE");
    expect(() => loadTokensFile(p)).toThrow(/bad\.json.*not valid JSON/);
    try {
      loadTokensFile(p);
    } catch (e) {
      expect(String(e)).not.toContain("SECRETVALUE");
    }
  });

  it("reports a missing file clearly", () => {
    expect(() => loadTokensFile(join(dir, "missing.json"))).toThrow(
      /Cannot read MCP_AUTH_TOKENS_FILE/,
    );
  });
});

describe("generateToken", () => {
  it("returns 32 random bytes as base64url plus the token's sha256", () => {
    const a = generateToken();
    const b = generateToken();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a.token, "base64url")).toHaveLength(32);
    expect(a.sha256).toBe(createHash("sha256").update(a.token).digest("hex"));
    expect(a.token).not.toBe(b.token);
  });
});

describe("authenticate", () => {
  const hermes = generateToken();
  const n8n = generateToken();
  const entries = parseTokens([
    { id: "hermes", sha256: hermes.sha256, scopes: ["notes:read"] },
    { id: "n8n", sha256: n8n.sha256, scopes: ["sync"] },
  ]);

  it("resolves a valid bearer token to its entry", () => {
    expect(authenticate(entries, `Bearer ${n8n.token}`)?.id).toBe("n8n");
    expect(authenticate(entries, `bearer ${hermes.token}`)?.id).toBe("hermes");
  });

  it.each([
    ["a missing header", undefined],
    ["an empty header", ""],
    ["another scheme", `Basic ${hermes.token}`],
    ["a bare token", hermes.token],
    ["extra parts", `Bearer ${hermes.token} x`],
    ["a short token", "Bearer abc"],
    ["an unknown token", `Bearer ${generateToken().token}`],
    ["the stored hash itself", `Bearer ${hermes.sha256}`],
  ])("rejects %s", (_label, header) => {
    expect(authenticate(entries, header)).toBeUndefined();
  });
});
