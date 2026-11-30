import { describe, expect, it } from "vitest";
import { loadHttpConfig, loadTransport } from "./config.js";

describe("loadTransport", () => {
  it("defaults to stdio", () => {
    expect(loadTransport({})).toBe("stdio");
    expect(loadTransport({ MCP_TRANSPORT: " " })).toBe("stdio");
  });

  it("accepts stdio and http, case-insensitively", () => {
    expect(loadTransport({ MCP_TRANSPORT: "stdio" })).toBe("stdio");
    expect(loadTransport({ MCP_TRANSPORT: "HTTP" })).toBe("http");
  });

  it("rejects anything else", () => {
    expect(() => loadTransport({ MCP_TRANSPORT: "sse" })).toThrow(
      /MCP_TRANSPORT must be "stdio" or "http"/,
    );
  });
});

describe("loadHttpConfig", () => {
  const base = { MCP_AUTH_TOKENS_FILE: "/run/secrets/tokens.json" };

  it("applies loopback-only defaults", () => {
    expect(loadHttpConfig(base)).toEqual({
      host: "127.0.0.1",
      port: 8080,
      tokensFile: "/run/secrets/tokens.json",
      allowedHosts: ["localhost:8080", "127.0.0.1:8080", "[::1]:8080"],
      allowedOrigins: [],
      maxBodyBytes: 12 * 1024 * 1024,
      rateLimitPerMin: 120,
      maxConcurrent: 16,
    });
  });
});

describe("loadHttpConfig validation", () => {
  const base = { MCP_AUTH_TOKENS_FILE: "/run/secrets/tokens.json" };

  it("requires MCP_AUTH_TOKENS_FILE", () => {
    expect(() => loadHttpConfig({})).toThrow(/MCP_AUTH_TOKENS_FILE is required/);
    expect(() => loadHttpConfig({ MCP_AUTH_TOKENS_FILE: " " })).toThrow(
      /MCP_AUTH_TOKENS_FILE is required/,
    );
  });

  it("parses numeric settings strictly", () => {
    const cfg = loadHttpConfig({
      ...base,
      MCP_HTTP_PORT: "0",
      MCP_HTTP_MAX_BODY_BYTES: "1024",
      MCP_RATE_LIMIT_PER_MIN: "5",
      MCP_HTTP_MAX_CONCURRENT: "2",
    });
    expect(cfg).toMatchObject({
      port: 0,
      maxBodyBytes: 1024,
      rateLimitPerMin: 5,
      maxConcurrent: 2,
    });
  });

  it.each([
    ["MCP_HTTP_PORT", "80a"],
    ["MCP_HTTP_PORT", "65536"],
    ["MCP_HTTP_PORT", "-1"],
    ["MCP_HTTP_PORT", "8080.5"],
    ["MCP_HTTP_MAX_BODY_BYTES", "0"],
    ["MCP_HTTP_MAX_BODY_BYTES", "1e6"],
    ["MCP_RATE_LIMIT_PER_MIN", "0"],
    ["MCP_HTTP_MAX_CONCURRENT", "0"],
    ["MCP_HTTP_MAX_CONCURRENT", "lots"],
  ])("rejects %s=%s", (name, value) => {
    expect(() => loadHttpConfig({ ...base, [name]: value })).toThrow(
      new RegExp(name),
    );
  });

  it("validates the bind host (blank = default)", () => {
    expect(() => loadHttpConfig({ ...base, MCP_HTTP_HOST: "  " })).not.toThrow();
    expect(loadHttpConfig({ ...base, MCP_HTTP_HOST: "0.0.0.0" }).host).toBe(
      "0.0.0.0",
    );
    expect(() =>
      loadHttpConfig({ ...base, MCP_HTTP_HOST: "http://0.0.0.0" }),
    ).toThrow(/MCP_HTTP_HOST/);
  });
});

describe("loadHttpConfig allowlists", () => {
  const base = { MCP_AUTH_TOKENS_FILE: "/t.json" };

  it("parses comma-separated, lowercased Host and Origin allowlists", () => {
    const cfg = loadHttpConfig({
      ...base,
      MCP_ALLOWED_HOSTS: " Notes.Example.com , mcp-standardnotes.ns.svc:8080,",
      MCP_ALLOWED_ORIGINS: "https://N8N.example.com",
    });
    expect(cfg.allowedHosts).toEqual([
      "notes.example.com",
      "mcp-standardnotes.ns.svc:8080",
    ]);
    expect(cfg.allowedOrigins).toEqual(["https://n8n.example.com"]);
  });

  it("follows the configured port in the default Host allowlist", () => {
    expect(loadHttpConfig({ ...base, MCP_HTTP_PORT: "9000" }).allowedHosts).toEqual(
      ["localhost:9000", "127.0.0.1:9000", "[::1]:9000"],
    );
  });

  it("rejects malformed origins", () => {
    expect(() =>
      loadHttpConfig({ ...base, MCP_ALLOWED_ORIGINS: "n8n.example.com" }),
    ).toThrow(/MCP_ALLOWED_ORIGINS/);
    expect(() =>
      loadHttpConfig({ ...base, MCP_ALLOWED_ORIGINS: "https://a.com/path" }),
    ).toThrow(/MCP_ALLOWED_ORIGINS/);
  });

  it("rejects wildcard hosts", () => {
    expect(() => loadHttpConfig({ ...base, MCP_ALLOWED_HOSTS: "*" })).toThrow(
      /MCP_ALLOWED_HOSTS/,
    );
  });
});
