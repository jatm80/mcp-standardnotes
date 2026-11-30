import { describe, expect, it } from "vitest";
import { resolveServerUrl } from "./serverUrl.js";

describe("resolveServerUrl", () => {
  it("defaults to the official server when SN_SERVER_URL is unset", () => {
    expect(resolveServerUrl({})).toBe("https://api.standardnotes.com");
  });

  it.each([
    ["https://api.standardnotes.com/", "https://api.standardnotes.com"],
    ["HTTPS://API.StandardNotes.com", "https://api.standardnotes.com"],
    ["https://api.standardnotes.com:443/", "https://api.standardnotes.com"],
  ])("normalises %s", (input, expected) => {
    expect(resolveServerUrl({ SN_SERVER_URL: input })).toBe(expected);
  });
});

describe("resolveServerUrl rejects unsafe URLs", () => {
  it("refuses plain http:// for a remote host", () => {
    expect(() =>
      resolveServerUrl({ SN_SERVER_URL: "http://api.standardnotes.com" }),
    ).toThrow(/https/);
  });

  it.each([
    ["not a url", /not a valid URL/],
    ["https://user:pw@api.standardnotes.com", /credentials/],
    ["https://api.standardnotes.com/?x=1", /query/],
    ["https://api.standardnotes.com/#frag", /fragment/],
    ["ftp://api.standardnotes.com", /https/],
    ["https://api.standardnotes.com/?", /query/],
    ["https://api.standardnotes.com/#", /fragment/],
  ])("refuses %s", (input, err) => {
    expect(() => resolveServerUrl({ SN_SERVER_URL: input })).toThrow(err);
  });

  it("never echoes userinfo back in the error", () => {
    expect(() =>
      resolveServerUrl({ SN_SERVER_URL: "https://bob:s3cret@api.standardnotes.com" }),
    ).toThrow(expect.objectContaining({ message: expect.not.stringContaining("s3cret") }));
  });
});

describe("resolveServerUrl host allowlist (SN_ALLOWED_HOSTS)", () => {
  it("refuses a host that is not in the default allowlist", () => {
    expect(() =>
      resolveServerUrl({ SN_SERVER_URL: "https://sync.example.com" }),
    ).toThrow(/SN_ALLOWED_HOSTS/);
  });

  it("accepts a self-hosted server listed in SN_ALLOWED_HOSTS", () => {
    expect(
      resolveServerUrl({
        SN_SERVER_URL: "https://Sync.Example.com/api/",
        SN_ALLOWED_HOSTS: " api.standardnotes.com , sync.example.com ",
      }),
    ).toBe("https://sync.example.com/api");
  });

  it("does not implicitly allow the official host once the list is overridden", () => {
    expect(() =>
      resolveServerUrl({
        SN_SERVER_URL: "https://api.standardnotes.com",
        SN_ALLOWED_HOSTS: "sync.example.com",
      }),
    ).toThrow(/SN_ALLOWED_HOSTS/);
  });

  it("matches on exact hostname, not suffix", () => {
    expect(() =>
      resolveServerUrl({
        SN_SERVER_URL: "https://evil-api.standardnotes.com.attacker.io",
      }),
    ).toThrow(/SN_ALLOWED_HOSTS/);
  });

  it("accepts an allowlist entry with an explicit port", () => {
    expect(
      resolveServerUrl({
        SN_SERVER_URL: "https://sync.example.com:8443",
        SN_ALLOWED_HOSTS: "sync.example.com:8443",
      }),
    ).toBe("https://sync.example.com:8443");
  });
});

describe("resolveServerUrl insecure loopback (SN_ALLOW_INSECURE_LOCALHOST)", () => {
  it.each([
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://127.10.0.1",
    "http://[::1]:3000",
  ])("allows %s when opted in and allowlisted", (input) => {
    const url = new URL(input);
    expect(
      resolveServerUrl({
        SN_SERVER_URL: input,
        SN_ALLOWED_HOSTS: url.hostname,
        SN_ALLOW_INSECURE_LOCALHOST: "true",
      }),
    ).toBe(url.origin);
  });

  it("still refuses http://localhost without the opt-in", () => {
    expect(() =>
      resolveServerUrl({
        SN_SERVER_URL: "http://localhost:3000",
        SN_ALLOWED_HOSTS: "localhost",
      }),
    ).toThrow(/https/);
  });

  it("never allows http:// for a non-loopback host, even with the opt-in", () => {
    expect(() =>
      resolveServerUrl({
        SN_SERVER_URL: "http://sync.example.com",
        SN_ALLOWED_HOSTS: "sync.example.com",
        SN_ALLOW_INSECURE_LOCALHOST: "true",
      }),
    ).toThrow(/https/);
  });

  it("does not treat localhost lookalikes as loopback", () => {
    expect(() =>
      resolveServerUrl({
        SN_SERVER_URL: "http://localhost.attacker.io",
        SN_ALLOWED_HOSTS: "localhost.attacker.io",
        SN_ALLOW_INSECURE_LOCALHOST: "true",
      }),
    ).toThrow(/https/);
  });

  it("still applies the allowlist to loopback hosts", () => {
    expect(() =>
      resolveServerUrl({
        SN_SERVER_URL: "http://localhost:3000",
        SN_ALLOW_INSECURE_LOCALHOST: "true",
      }),
    ).toThrow(/SN_ALLOWED_HOSTS/);
  });
});
