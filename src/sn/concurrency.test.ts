import { describe, expect, it } from "vitest";
import { Mutex, SingleFlight } from "./concurrency.js";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Mutex", () => {
  it("runs critical sections one at a time, in arrival order", async () => {
    const m = new Mutex();
    const events: string[] = [];
    const gate = deferred();
    const a = m.run(async () => {
      events.push("a:start");
      await gate.promise;
      events.push("a:end");
    });
    const b = m.run(async () => {
      events.push("b:start");
      events.push("b:end");
    });
    await Promise.resolve();
    expect(events).toEqual(["a:start"]);
    gate.resolve();
    await Promise.all([a, b]);
    expect(events).toEqual(["a:start", "a:end", "b:start", "b:end"]);
  });

  it("releases the lock when a critical section throws", async () => {
    const m = new Mutex();
    await expect(
      m.run(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(m.run(async () => "next")).resolves.toBe("next");
  });

  it("lets a section that already holds the lock re-enter instead of deadlocking", async () => {
    const m = new Mutex();
    const out = await m.run(async () => {
      const inner = await m.run(async () => "inner");
      return `outer+${inner}`;
    });
    expect(out).toBe("outer+inner");
  });

  it("does not let an unrelated caller in while a section is running", async () => {
    const m = new Mutex();
    const gate = deferred();
    let otherRan = false;
    const a = m.run(async () => {
      await gate.promise;
      // Re-entry from the holder still works while an outsider is queued.
      await m.run(async () => undefined);
      expect(otherRan).toBe(false);
    });
    const b = m.run(async () => {
      otherRan = true;
    });
    gate.resolve();
    await Promise.all([a, b]);
    expect(otherRan).toBe(true);
  });
});

describe("SingleFlight", () => {
  it("shares one in-flight call between concurrent callers", async () => {
    const sf = new SingleFlight<string>();
    const gate = deferred<string>();
    let calls = 0;
    const work = () => {
      calls++;
      return gate.promise;
    };
    const all = Promise.all([sf.do(work), sf.do(work), sf.do(work)]);
    gate.resolve("fresh");
    await expect(all).resolves.toEqual(["fresh", "fresh", "fresh"]);
    expect(calls).toBe(1);
  });

  it("starts a new call once the previous one has settled, even after a failure", async () => {
    const sf = new SingleFlight<number>();
    let calls = 0;
    await expect(
      sf.do(async () => {
        calls++;
        throw new Error("nope");
      }),
    ).rejects.toThrow("nope");
    await expect(sf.do(async () => ++calls)).resolves.toBe(2);
  });
});
