// The files the gate step leaves for the later steps of the Action, under `$RUNNER_TEMP/codeplumb/`.
import { join } from "node:path";

/** `check.json`: the CLI's report as printed. `gate.json`: the `GateResult` the comment step renders. */
export type HandOffName = "check.json" | "gate.json";

/** The path of a hand-off file, or undefined when the runner sets no `RUNNER_TEMP`. */
export function handOffPath(env: NodeJS.ProcessEnv, name: HandOffName): string | undefined {
  const dir = (env.RUNNER_TEMP ?? "").trim();
  return dir === "" ? undefined : join(dir, "codeplumb", name);
}
