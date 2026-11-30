import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "./logger.js";

describe("logger", () => {
  afterEach(() => vi.restoreAllMocks());

  it("writes redacted lines to stderr only (stdout is the MCP channel)", () => {
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    logger.info("Login OK for alice@example.com", {
      email: "alice@example.com",
      sessionPayload: { access_token: "tok" },
      header: "Bearer abc.def.ghi",
      note: "3f2b8c1e-5a4d-4e6f-9a0b-1c2d3e4f5a6b",
    });

    expect(out).not.toHaveBeenCalled();
    const line = String(err.mock.calls[0]?.[0]);
    expect(line).not.toContain("alice@");
    expect(line).not.toContain("tok\"");
    expect(line).not.toContain("abc.def.ghi");
    expect(line).toContain("a***@example.com");
    expect(line).toContain("3f2b8c1e-5a4d-4e6f-9a0b-1c2d3e4f5a6b");
  });
});
