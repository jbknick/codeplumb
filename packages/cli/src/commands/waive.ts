import fs from "node:fs";
import path from "node:path";
import {
  parseWaivers,
  readCatches,
  resolvePaths,
  utcDay,
  WAIVABLE_CHECKS,
  WAIVER_MAX_DAYS,
  WAIVER_REASON_MAX,
  WAIVERS_FILE,
  type Waiver,
  WaiverSchema,
} from "@codeplumb/core";
import type { Command } from "commander";
import { CheckUsageError, runCheck } from "../check/run.js";
import { EXIT_OK, fail, writeStdout } from "./shared.js";

const EXIT_USAGE = 2;
const DEFAULT_DAYS = 30;
const DAY_MS = 86_400_000;

/** A wrong argument: `codeplumb waive` exits 2 and writes nothing. */
class WaiveUsageError extends Error {}

export interface WaiveOptions {
  reason?: string;
  days?: string;
  check?: string;
  json?: boolean;
}

export interface WaiveResult {
  key: string;
  check: string;
  expires: string;
  removedExpired: number;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function validate(key: string, opts: WaiveOptions): { reason: string; days: number } {
  if (!/^[0-9a-f]{16}$/.test(key))
    throw new WaiveUsageError(`invalid key ${key}: expected 16 lowercase hex characters`);
  const reason = (opts.reason ?? "").trim();
  if (reason === "") throw new WaiveUsageError("--reason is required (1 to 200 characters)");
  if (reason.length > WAIVER_REASON_MAX)
    throw new WaiveUsageError(`--reason is ${reason.length} characters; the most is ${WAIVER_REASON_MAX}`);
  if (CONTROL.test(reason)) throw new WaiveUsageError("--reason must be one line without control characters");
  let days = DEFAULT_DAYS;
  if (opts.days !== undefined) {
    if (!/^\d+$/.test(opts.days.trim()))
      throw new WaiveUsageError("--days must be a whole number from 1 to 90");
    days = Number(opts.days.trim());
    if (days < 1 || days > WAIVER_MAX_DAYS)
      throw new WaiveUsageError("--days must be a whole number from 1 to 90");
  }
  if (opts.check !== undefined && !(WAIVABLE_CHECKS as readonly string[]).includes(opts.check))
    throw new WaiveUsageError(`--check must be one of ${WAIVABLE_CHECKS.join(", ")}`);
  return { reason, days };
}

/** `--check`, else the current finding with that key, else the newest catch-log entry with it. */
async function lookupCheck(cwd: string, key: string, given: string | undefined): Promise<string> {
  if (given !== undefined) return given;
  try {
    const hit = (await runCheck(cwd, { quiet: true })).findings.find((f) => f.key === key);
    if (hit !== undefined) return hit.check;
  } catch (e) {
    // No base to compare with: fall back to the catch log. Anything else is a real error.
    if (!(e instanceof CheckUsageError)) throw e;
  }
  const entries = readCatches(resolvePaths(cwd).logsDir).filter((e) => e.key === key);
  const newest = entries.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0))[0];
  if (newest !== undefined && (WAIVABLE_CHECKS as readonly string[]).includes(newest.check))
    return newest.check;
  throw new WaiveUsageError(`unknown key ${key}: run codeplumb check to list keys, or pass --check`);
}

/** Adds (or replaces) the waiver for `key` in the working tree's `.codeplumb/waivers.json`; writes nothing else. */
export async function waive(
  cwd: string,
  key: string,
  opts: WaiveOptions,
  now: Date = new Date(),
): Promise<WaiveResult> {
  const { reason, days } = validate(key, opts);
  const check = await lookupCheck(cwd, key, opts.check);
  const file = path.join(resolvePaths(cwd).root, WAIVERS_FILE);
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  const parsed = parseWaivers(text);
  if (parsed.error !== undefined) throw new Error(parsed.error);
  const today = utcDay(now);
  const expires = utcDay(new Date(Date.parse(`${today}T00:00:00Z`) + days * DAY_MS));
  const entry = WaiverSchema.parse({ key, check, reason, expires });
  const others = parsed.waivers.filter((w) => w.key !== key);
  const kept = others.filter((w) => w.expires >= today);
  const list: Waiver[] = [...kept, entry]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((w) => ({ key: w.key, check: w.check, reason: w.reason, expires: w.expires }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, waivers: list }, null, 2)}\n`);
  return { key, check, expires, removedExpired: others.length - kept.length };
}

export function registerWaive(program: Command): void {
  program
    .command("waive")
    .exitOverride((e) => process.exit(e.exitCode === 0 ? 0 : EXIT_USAGE))
    .description(
      "Waive one blocking finding until a date (at most 90 days) by adding it to .codeplumb/waivers.json; commit the file for review",
    )
    .argument("<key>", "the finding key printed by codeplumb check (16 hex characters)")
    .option("--reason <text>", "why the finding is intended (1 to 200 characters, one line)")
    .option("--days <n>", "days until the waiver expires, 1 to 90", String(DEFAULT_DAYS))
    .option("--check <check>", `the finding's check (${WAIVABLE_CHECKS.join(", ")}); skips the key lookup`)
    .option("--json", "print the result as JSON")
    .action(async (key: string, opts: WaiveOptions) => {
      try {
        const r = await waive(process.cwd(), key, opts);
        if (opts.json === true) writeStdout(`${JSON.stringify(r)}\n`);
        else {
          let text = `Waived ${r.key} (${r.check}) until ${r.expires}. Commit ${WAIVERS_FILE}; a waiver counts only after the pull request that adds it is merged to the base branch.\n`;
          if (r.removedExpired > 0) text += `Removed ${r.removedExpired} expired waiver(s).\n`;
          writeStdout(text);
        }
        process.exitCode = EXIT_OK;
      } catch (err) {
        if (err instanceof WaiveUsageError) {
          process.stderr.write(`codeplumb: ${err.message}\n`);
          process.exitCode = EXIT_USAGE;
        } else process.exitCode = fail(err);
      }
    });
}
