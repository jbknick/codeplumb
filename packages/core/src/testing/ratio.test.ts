import { describe, expect, it } from "vitest";
import { cpuMs, expectProportional, expectProportionalAsync } from "./ratio.js";

/** Builds and serializes `units` numbers: a steady cost in proportion to `units`, whatever the engine does with a loop. */
function work(units: number): number {
  return JSON.stringify(Array.from({ length: units }, (_, i) => i * 7)).length;
}

const SMALL = 500;
const FACTOR = 8;

describe("expectProportional", () => {
  it("passes a linear path", { timeout: 120_000, retry: 2 }, () => {
    expectProportional(
      () => work(SMALL),
      () => work(SMALL * FACTOR),
      FACTOR,
    );
  });

  it("fails a quadratic path", { timeout: 120_000, retry: 2 }, () => {
    const quadratic = (n: number) => () => {
      // k times the small cost for each of k steps: the cost grows with the square of the input size
      const k = n / SMALL;
      for (let i = 0; i < k * k; i++) work(SMALL);
    };
    expect(() => expectProportional(quadratic(SMALL), quadratic(SMALL * FACTOR), FACTOR)).toThrow(
      /small .* ms, big/,
    );
  });

  it("fails a path that does not shrink for a smaller input when a cap is expected (factor 1)", () => {
    expect(() =>
      expectProportional(
        () => work(SMALL),
        () => work(SMALL * FACTOR),
        1,
      ),
    ).toThrow();
  });

  it("reaches the 4 ms target for a very fast small side (the old cap of 500 calls left it near 1 ms)", () => {
    // A few microseconds per call: 500 calls last a millisecond or two, so the target takes thousands of calls.
    let calls = 0;
    const fast = () => {
      calls++;
      work(5);
    };
    expectProportional(fast, () => work(5 * FACTOR), FACTOR);
    // warm-ups, calibration, three rounds: the old cap of 500 calls allowed about 2,500 at most
    expect(calls).toBeGreaterThan(5000);
  });

  it("passes a linear async path and fails a quadratic one", { timeout: 120_000, retry: 2 }, async () => {
    const linear = (n: number) => async () => {
      await Promise.resolve();
      work(n);
    };
    await expectProportionalAsync(linear(SMALL), linear(SMALL * FACTOR), FACTOR);
    const quadratic = (n: number) => async () => {
      await Promise.resolve();
      const k = n / SMALL;
      for (let i = 0; i < k * k; i++) work(SMALL);
    };
    await expect(
      expectProportionalAsync(quadratic(SMALL), quadratic(SMALL * FACTOR), FACTOR),
    ).rejects.toThrow(/small .* ms, big/);
  });

  it("measures CPU time that moves forward", () => {
    const a = cpuMs();
    work(200_000);
    expect(cpuMs()).toBeGreaterThan(a);
  });
});
