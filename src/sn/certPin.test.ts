import type { PeerCertificate } from "node:tls";
import { describe, expect, it } from "vitest";
import { pinnedServerIdentity } from "./http.js";

const FP_A = "AA:".repeat(31) + "AA";
const FP_B = "BB:".repeat(31) + "BB";

function cert(host: string, fingerprint256: string): PeerCertificate {
  return {
    subject: { CN: host },
    subjectaltname: `DNS:${host}`,
    fingerprint256,
  } as unknown as PeerCertificate;
}

describe("pinnedServerIdentity (SN_CERT_FINGERPRINT)", () => {
  it("still enforces hostname verification when the pin matches", () => {
    const check = pinnedServerIdentity(FP_A);
    const err = check("sync.example.com", cert("other.example.com", FP_A));
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).not.toMatch(/pinning/);
  });

  it("accepts the pinned certificate for the right host", () => {
    const check = pinnedServerIdentity(FP_A);
    expect(check("sync.example.com", cert("sync.example.com", FP_A))).toBeUndefined();
  });

  it("rejects a certificate whose fingerprint is not pinned", () => {
    const check = pinnedServerIdentity(FP_A);
    expect(
      check("sync.example.com", cert("sync.example.com", FP_B))?.message,
    ).toMatch(/pinning mismatch/);
  });

  it("accepts any pin from a comma-separated list (rotation overlap)", () => {
    const check = pinnedServerIdentity(`${FP_A}, ${FP_B.toLowerCase()}`);
    expect(check("sync.example.com", cert("sync.example.com", FP_A))).toBeUndefined();
    expect(check("sync.example.com", cert("sync.example.com", FP_B))).toBeUndefined();
    expect(
      check("sync.example.com", cert("sync.example.com", "CC:".repeat(31) + "CC")),
    ).toBeInstanceOf(Error);
  });

  it.each(["", "zz", `${FP_A},nothex`, " , "])(
    "refuses a malformed pin list %j",
    (spec) => {
      expect(() => pinnedServerIdentity(spec)).toThrow(/SN_CERT_FINGERPRINT/);
    },
  );
});
