import { describe, expect, it } from "vitest";
import { loadPolicy } from "./policy.js";

describe("loadPolicy", () => {
  it("defaults keep current behaviour except permanent purge (opt-in)", () => {
    expect(loadPolicy({})).toEqual({
      readOnly: false,
      allowPermanentDelete: false,
      allowTagDelete: true,
      hideProtected: false,
    });
  });

  it("reads SN_HIDE_PROTECTED", () => {
    expect(loadPolicy({ SN_HIDE_PROTECTED: "true" }).hideProtected).toBe(true);
  });

  it.each([
    ["true", true],
    ["TRUE", true],
    ["1", true],
    ["yes", true],
    ["false", false],
    ["0", false],
    ["no", false],
  ])("parses SN_READ_ONLY=%s", (v, expected) => {
    expect(loadPolicy({ SN_READ_ONLY: v }).readOnly).toBe(expected);
  });

  it("refuses an unrecognised flag value rather than guessing", () => {
    expect(() => loadPolicy({ SN_READ_ONLY: "ture" })).toThrow(/SN_READ_ONLY/);
  });
});
