// `it` for tests that assert time. The mutation runner (scripts/describe-mutations.ts) sets
// CODEPLUMB_MUTATION_RUN, because a slow machine could otherwise turn a timing failure into a false "killed" mutation.
import { it } from "vitest";
import { expectProportional } from "../testing/ratio.js";

export const MUTATION_RUN: boolean = process.env.CODEPLUMB_MUTATION_RUN !== undefined;

/** Options of a ratio test: it runs for a while on a busy machine, and a noisy sample is retried. */
export const RATIO_OPTIONS = { timeout: 120_000, retry: 2 } as const;

export function itTiming(name: string, fn: () => void | Promise<void>, options?: typeof RATIO_OPTIONS): void {
  if (MUTATION_RUN) it.skip(name, fn);
  else if (options) it(name, options, fn);
  else it(name, fn);
}

/**
 * Fails when `run` costs more on `text` than a linear path would, compared with its cost on the first eighth of
 * `text` (the two are timed in turns, so a busy machine slows both). `factor` is the allowance: 8 for a path that
 * may grow with its input, 1 for a path that must stop growing because its input is capped before the work starts.
 */
export function expectLinear(label: string, run: (text: string) => unknown, text: string, factor = 8): void {
  const small = text.slice(0, Math.floor(text.length / 8));
  try {
    expectProportional(
      () => run(small),
      () => run(text),
      factor,
    );
  } catch (e) {
    throw new Error(`${label}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
