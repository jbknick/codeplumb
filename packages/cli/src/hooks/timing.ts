/**
 * Env-gated step timing of the Stop hook (`CODEPLUMB_HOOK_TIMING=1`, off by default): each `timed` call adds its wall
 * time to a named step, and one line `codeplumb-timing {"step": ms, ...}` goes to stderr when the process exits. Used
 * by `evals/bench/stop-hook-large.ts`. Never changes a result.
 */
const ON = process.env.CODEPLUMB_HOOK_TIMING === "1";
const totals = new Map<string, number>();
let hooked = false;

function flush(): void {
  if (totals.size === 0) return;
  const o = Object.fromEntries([...totals].map(([k, v]) => [k, Math.round(v * 10) / 10]));
  process.stderr.write(`codeplumb-timing ${JSON.stringify(o)}\n`);
}

function add(name: string, ms: number): void {
  if (!hooked) {
    hooked = true;
    process.on("exit", flush);
  }
  totals.set(name, (totals.get(name) ?? 0) + ms);
}

/** Runs `fn` and, when timing is on, adds its wall time to `name`. */
export function timed<T>(name: string, fn: () => T): T {
  if (!ON) return fn();
  const t0 = performance.now();
  try {
    const r = fn();
    if (r instanceof Promise) {
      return r.finally(() => add(name, performance.now() - t0)) as T;
    }
    add(name, performance.now() - t0);
    return r;
  } catch (e) {
    add(name, performance.now() - t0);
    throw e;
  }
}
