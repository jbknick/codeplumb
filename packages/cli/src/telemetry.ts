import { createInterface } from "node:readline";
import {
  loadConfig,
  markTelemetryNotice,
  resolvePaths,
  sendTelemetry,
  setTelemetry,
  TELEMETRY_KEY,
  TELEMETRY_NOTICE,
  TELEMETRY_OPT_OUT,
  TELEMETRY_SUMMARY,
  telemetryStatus,
  telemetryTeamOrg,
} from "@codeplumb/core";
import type { Command } from "commander";

/** How long a finished command may wait for its usage event. */
export const FINISH_MS = 1000;
/** Hooks make no network call, and `telemetry` is how one opts out. */
const UNTRACKED = new Set(["hook", "telemetry"]);
/** These print the notice even when an agent runs them, since they are how every harness is set up. */
const SETUP = new Set(["init", "setup"]);

export interface TrackOptions {
  version: string;
  env?: NodeJS.ProcessEnv;
  interactive?: boolean;
  /** Asks a question on the terminal; `undefined` when the input ended with no answer. */
  ask?: (question: string) => Promise<string | undefined>;
  errOut?: (text: string) => void;
  fetch?: typeof fetch;
  key?: string;
}

function askOnTerminal(question: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    let answer: string | undefined;
    rl.on("close", () => resolve(answer));
    rl.question(question, (a) => {
      answer = a;
      rl.close();
    });
  });
}

/** `rules lint` for `codeplumb rules lint`: the registered names only, never an argument or an option. */
function commandPath(command: Command, program: Command): string[] {
  const names: string[] = [];
  for (let c: Command | null = command; c !== null && c !== program; c = c.parent) names.unshift(c.name());
  return names;
}

/** `init` on a terminal asks; other commands show the notice once. Neither happens after the user has chosen. */
async function askOrNotify(name: string, env: NodeJS.ProcessEnv, o: TrackOptions): Promise<void> {
  const status = telemetryStatus(env, o.key);
  if (!status.ask) return;
  const errOut = o.errOut ?? ((t: string) => void process.stderr.write(t));
  const interactive = o.interactive ?? (process.stdin.isTTY === true && process.stderr.isTTY === true);
  if (name === "init" && interactive) {
    errOut(`${TELEMETRY_SUMMARY}\n`);
    const answer = await (o.ask ?? askOnTerminal)("Do you want to opt out? [y/N] ");
    if (answer === undefined) return;
    const optOut = /^\s*y(es)?\s*$/i.test(answer);
    setTelemetry(!optOut, env);
    errOut(optOut ? "Usage analytics are off.\n" : `Usage analytics are on. ${TELEMETRY_OPT_OUT}\n`);
    return;
  }
  if (status.reason !== "not_asked" || !(interactive || SETUP.has(name))) return;
  errOut(`${TELEMETRY_NOTICE}\n`);
  markTelemetryNotice(env);
}

/**
 * Usage analytics of the CLI (spec section 4, "Usage analytics"): one `plugin_command_used` per command, sent while the
 * command runs. Call `finish` when it is done. Never throws and never changes the exit code.
 */
export function trackCommands(program: Command, o: TrackOptions): { finish(): Promise<void> } {
  const env = o.env ?? process.env;
  const abort = new AbortController();
  let sending: Promise<unknown> | undefined;
  program.hook("preAction", async (_program, action) => {
    try {
      const names = commandPath(action, program);
      const name = names[0] ?? "";
      if ((o.key ?? TELEMETRY_KEY) === "" || UNTRACKED.has(name)) return;
      await askOrNotify(name, env, o);
      if (!telemetryStatus(env, o.key).on) return;
      let teamOrg: string | undefined;
      try {
        teamOrg = telemetryTeamOrg(loadConfig(resolvePaths(process.cwd(), env)), env);
      } catch {
        // not in a repository: no team to name
      }
      sending = sendTelemetry([{ event: "plugin_command_used", command: names.join(" ") }], {
        env,
        version: o.version,
        ...(teamOrg === undefined ? {} : { teamOrg }),
        ...(o.key === undefined ? {} : { key: o.key }),
        ...(o.fetch === undefined ? {} : { fetch: o.fetch }),
        signal: abort.signal,
      });
    } catch {
      // analytics never stop a command
    }
  });
  return {
    async finish() {
      if (sending === undefined) return;
      const limit = setTimeout(() => abort.abort(), FINISH_MS);
      await sending;
      clearTimeout(limit);
    },
  };
}
