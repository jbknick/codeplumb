// A copy of packages/core/src/testing/ratio.ts (the core package depends on this one, so its tests cannot be imported here).
// Keep the two in step.
import { expect } from "vitest";

/** What a linear path may cost over `factor` times the small input: 3 times it plus 5 ms, for a busy machine. */
const NOISE_FACTOR = 3;
const NOISE_MS = 5;
/** A sample is timed over enough calls to take at least this long, so that a clock tick is not the measurement. */
const MIN_SAMPLE_MS = 4;
/** The doubling of the repeat count stops after this many steps (up to 65,536 calls per sample), target reached or not. */
const MAX_DOUBLINGS = 16;
/** A calibration sample that reaches the target is confirmed by this many samples in all, and the best counts. */
const CALIBRATION_SAMPLES = 3;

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

/** CPU time in ms of `reps` calls of the async `fn`, each awaited before the next. */
async function timedAsync(fn: () => unknown, reps: number): Promise<number> {
  const t = cpuMs();
  for (let i = 0; i < reps; i++) await fn();
  return cpuMs() - t;
}

function check(s: number, b: number, factor: number): void {
  expect(b, `small ${s.toFixed(1)} ms, big ${b.toFixed(1)} ms`).toBeLessThanOrEqual(
    NOISE_FACTOR * factor * s + NOISE_MS,
  );
}

/**
 * Fails when `big` (which works on an input `factor` times the size of the one `small` works on) costs more than a
 * linear path would, with room for a busy machine: for `factor` 8 the bound is 24 times the small cost plus 5 ms, and
 * a quadratic path costs 64 times. Each side is the best of three samples taken in turns after one warm-up of each,
 * and a sample is as many calls as it takes for the small side to last at least 4 ms (at most 65,536 calls). A hang
 * is caught by the test timeout: give a test that uses this `{ timeout: 120_000, retry: 2 }`.
 */
export function expectProportional(small: () => unknown, big: () => unknown, factor: number): void {
  timed(small, 1);
  timed(big, 1);
  // The repeat count comes from warm timings (the first calls pay for compiling the code), doubled until the best of
  // CALIBRATION_SAMPLES samples of the small side lasts MIN_SAMPLE_MS of CPU time (one slow sample must not end the
  // doubling early), or MAX_DOUBLINGS steps are done. It is the same for both sides.
  let reps = 1;
  for (let step = 0; step < MAX_DOUBLINGS; step++) {
    let calibration = timed(small, reps);
    // A sample below the target cannot be rescued by taking the best; only one that reached it is checked again.
    for (let i = 1; i < CALIBRATION_SAMPLES && calibration >= MIN_SAMPLE_MS; i++)
      calibration = Math.min(calibration, timed(small, reps));
    if (calibration >= MIN_SAMPLE_MS) break;
    reps *= 2;
  }
  const best = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let round = 0; round < 3; round++)
    [small, big].forEach((fn, i) => {
      best[i] = Math.min(best[i] as number, timed(fn, reps));
    });
  check(best[0] as number, best[1] as number, factor);
}

/** `expectProportional` for a path that returns a promise: each call is awaited before the next. */
export async function expectProportionalAsync(
  small: () => unknown,
  big: () => unknown,
  factor: number,
): Promise<void> {
  await timedAsync(small, 1);
  await timedAsync(big, 1);
  let reps = 1;
  for (let step = 0; step < MAX_DOUBLINGS; step++) {
    let calibration = await timedAsync(small, reps);
    for (let i = 1; i < CALIBRATION_SAMPLES && calibration >= MIN_SAMPLE_MS; i++)
      calibration = Math.min(calibration, await timedAsync(small, reps));
    if (calibration >= MIN_SAMPLE_MS) break;
    reps *= 2;
  }
  const best = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let round = 0; round < 3; round++)
    for (const [i, fn] of [small, big].entries())
      best[i] = Math.min(best[i] as number, await timedAsync(fn, reps));
  check(best[0] as number, best[1] as number, factor);
}
