import { expect } from "vitest";

/** What a linear path may cost over `factor` times the small input: 3 times it plus 5 ms, for a busy machine. */
const NOISE_FACTOR = 3;
const NOISE_MS = 5;
/** A sample is timed over enough calls to take at least this long, so that a clock tick is not the measurement. */
const MIN_SAMPLE_MS = 4;
const MAX_REPS = 500;

/**
 * CPU time of this process (user plus system, all threads) in ms. A busy machine takes the CPU away for stretches of
 * wall-clock time that a long sample spans and a short one escapes, which skews a ratio; CPU time does not count them.
 */
export function cpuMs(): number {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
}

/** CPU time in ms of `reps` calls of `fn`. */
function timed(fn: () => unknown, reps: number): number {
  const t = cpuMs();
  for (let i = 0; i < reps; i++) fn();
  return cpuMs() - t;
}

/**
 * Fails when `big` (which works on an input `factor` times the size of the one `small` works on) costs more than a
 * linear path would, with room for a busy machine: for `factor` 8 the bound is 24 times the small cost plus 5 ms, and
 * a quadratic path costs 64 times. Each side is the best of three samples taken in turns after one warm-up of each,
 * and a sample is as many calls as it takes for the small side to last at least 4 ms. A hang is caught by the test timeout: give a test that
 * uses this `{ timeout: 120_000, retry: 2 }`.
 */
export function expectProportional(small: () => unknown, big: () => unknown, factor: number): void {
  timed(small, 1);
  timed(big, 1);
  // The repeat count comes from warm timings (the first calls pay for compiling the code), doubled until a sample of
  // the small side lasts MIN_SAMPLE_MS of CPU time, and is the same for both sides.
  let reps = 1;
  while (reps < MAX_REPS && timed(small, reps) < MIN_SAMPLE_MS) reps *= 2;
  const best = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let round = 0; round < 3; round++)
    [small, big].forEach((fn, i) => {
      best[i] = Math.min(best[i] as number, timed(fn, reps));
    });
  const [s, b] = best as [number, number];
  expect(b, `small ${s.toFixed(1)} ms, big ${b.toFixed(1)} ms`).toBeLessThanOrEqual(
    NOISE_FACTOR * factor * s + NOISE_MS,
  );
}
