import { describe, expect, it } from "vitest";
import { RateLimiter } from "./rateLimit.js";

describe("RateLimiter", () => {
  it("allows a burst up to the per-minute limit, then asks to retry", () => {
    let now = 0;
    const rl = new RateLimiter(3, () => now);
    expect([rl.take("a"), rl.take("a"), rl.take("a")]).toEqual([0, 0, 0]);
    // 3/min = one token every 20 s.
    expect(rl.take("a")).toBe(20);
    now = 5_000;
    expect(rl.take("a")).toBe(15);
  });

  it("refills over time without exceeding the limit", () => {
    let now = 0;
    const rl = new RateLimiter(2, () => now);
    rl.take("a");
    rl.take("a");
    now = 30_000; // one token back
    expect(rl.take("a")).toBe(0);
    expect(rl.take("a")).toBeGreaterThan(0);
    now = 10 * 60_000;
    expect([rl.take("a"), rl.take("a")]).toEqual([0, 0]);
    expect(rl.take("a")).toBeGreaterThan(0);
  });

  it("keeps a separate bucket per key", () => {
    const rl = new RateLimiter(1, () => 0);
    expect(rl.take("a")).toBe(0);
    expect(rl.take("b")).toBe(0);
    expect(rl.take("a")).toBeGreaterThan(0);
  });
});
