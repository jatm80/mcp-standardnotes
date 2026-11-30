import { describe, expect, it } from "vitest";
import { redact, redactString } from "./redact.js";

describe("redact", () => {
  it("redacts sensitive keys case-insensitively", () => {
    expect(redact({ password: "hunter2", title: "ok" })).toEqual({
      password: "[REDACTED]",
      title: "ok",
    });
    expect(redact({ RootKey: "abc", Session: "def" })).toEqual({
      RootKey: "[REDACTED]",
      Session: "[REDACTED]",
    });
  });

  it("redacts long token-like strings in values", () => {
    const token = "abcdef0123456789ABCDEF0123456789abcdef";
    expect(redact({ note: `token=${token} end` })).toEqual({
      note: "token=[REDACTED] end",
    });
  });

  it("recurses into arrays and nested objects", () => {
    expect(
      redact({
        items: [{ authKey: "x", label: "keep" }],
        safe: "value",
      }),
    ).toEqual({
      items: [{ authKey: "[REDACTED]", label: "keep" }],
      safe: "value",
    });
  });

  it("caps recursion depth", () => {
    const deep: Record<string, unknown> = {};
    let cur = deep;
    for (let i = 0; i < 20; i++) {
      const next: Record<string, unknown> = {};
      cur.next = next;
      cur = next;
    }
    expect(() => redact(deep)).not.toThrow();
  });

  it("passes through primitives", () => {
    expect(redact(42)).toBe(42);
    expect(redact(null)).toBe(null);
    expect(redact(undefined)).toBe(undefined);
  });

  it("redactString masks long tokens only", () => {
    expect(redactString("short ok")).toBe("short ok");
    expect(redactString("x ".repeat(5) + "A".repeat(40))).toContain(
      "[REDACTED]",
    );
  });
});

// Every key below carried a secret through the old `\b…\b` regex unredacted
// (Plan.md F3 probe). Keys are normalised (case, `_`, `-`) before matching.
describe("redact: sensitive keys", () => {
  it.each([
    "password",
    "pw",
    "pw_nonce",
    "mk",
    "ak",
    "authKey",
    "masterKey",
    "masterKeyHex",
    "rootKey",
    "itemsKey",
    "items_key",
    "enc_item_key",
    "serverPassword",
    "session",
    "sessionPayload",
    "access_token",
    "refresh_token",
    "accessToken",
    "csrf-token",
    "code_verifier",
    "code_challenge",
    "mfa_code",
    "mfa_1a2b3c",
    "secret",
    "apiKey",
    "api_key",
    "Authorization",
    "cookie",
    "jwt",
    "content",
    "text",
  ])("masks the value under %s", (key) => {
    expect(redact({ [key]: "x" })).toEqual({ [key]: "[REDACTED]" });
  });

  it.each(["title", "uuid", "noteType", "message", "status", "email"])(
    "keeps the key %s",
    (key) => {
      expect(redact({ [key]: "x" })).toEqual({ [key]: "x" });
    },
  );
});

describe("redactString: secret-looking values", () => {
  it.each([
    ["Bearer abc.def.ghi", "Bearer abc.def.ghi"],
    ["authorization: bearer s3cr3t", "s3cr3t"],
    [
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln here",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
    ],
    [
      "payload 004:bm9uY2U=:Y2lwaGVy:eyJ1IjoiYSJ9 end",
      "004:bm9uY2U=:Y2lwaGVy:eyJ1IjoiYSJ9",
    ],
    ["hex " + "a1".repeat(32), "a1".repeat(32)],
    ["b64 " + "QUJD".repeat(10) + "==", "QUJD".repeat(10)],
  ])("masks the secret in %j", (input, secret) => {
    const out = redactString(input);
    expect(out).not.toContain(secret);
    expect(out).toContain("[REDACTED]");
    expect(redact({ msg: input })).toEqual({ msg: out });
  });

  it("leaves UUIDs intact so logs stay diagnosable", () => {
    const line = "Failed to decrypt note 3f2b8c1e-5a4d-4e6f-9a0b-1c2d3e4f5a6b (items_key 11111111-1111-4111-8111-111111111111)";
    expect(redactString(line)).toBe(line);
  });

  it("leaves ordinary URLs and hostnames intact", () => {
    const line = "POST https://api.standardnotes.com/v1/items failed";
    expect(redactString(line)).toBe(line);
  });
});

describe("redact: emails", () => {
  it("masks the local part of an email address in strings", () => {
    expect(redactString("Login OK for alice.smith@example.com")).toBe(
      "Login OK for a***@example.com",
    );
  });

  it("masks emails in object values", () => {
    expect(redact({ email: "bob@example.org", n: 1 })).toEqual({
      email: "b***@example.org",
      n: 1,
    });
  });
});
