import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type DriftCountRow,
  DriftCountRowSchema,
  type DriftCounts,
  LIMITS,
  LOCAL_EVENTS,
} from "@codeplumb/protocol";
import type { CatchEntry } from "../catchlog/log.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { Rules } from "../rules/schema.js";
import { buildLocalCounts } from "./local.js";
import { finishRows } from "./names.js";

/**
 * The counts ledger (spec section 14, "Counts from several worktrees"). A catch log belongs to one worktree, but the
 * server keeps one total per machine, repository and month, so each send leaves this worktree's rows in
 * `~/.codeplumb/counts/<repository>/<month>/<worktree>.json` and sends the sum of every file there. A file holds
 * check, group, event and count only: no path.
 */

/** The team a send goes to; absent when none is linked (then there is no ledger to add). */
export interface LedgerTeam {
  server?: string;
  org?: string;
}

type LocalCounts = Extract<DriftCounts, { source: "local" }>;

const FILE = /^[0-9a-f]{16}\.json$/;
const MONTH = /^\d{4}-\d{2}$/;
const sha16 = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** One directory per server, organization and repository: counts gathered for one team never reach another. */
function repoDir(paths: CodePlumbPaths, team: LedgerTeam): string | undefined {
  if (team.server === undefined || team.org === undefined) return undefined;
  const id = sha16(`${team.server}\0${team.org}\0${paths.repo}`);
  return path.join(path.dirname(paths.globalConfigPath), "counts", id);
}

const LOG_ID = /^[0-9a-f]{16}$/;

function readId(file: string): string | undefined {
  try {
    const id = fs.readFileSync(file, "utf8");
    return LOG_ID.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Writes an id when `file` has none. The id is written to a temporary file and then linked in place, so no process or
 * crash leaves half an id, and of two processes that start together one id wins. An empty or invalid file is replaced.
 */
function makeId(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, randomBytes(8).toString("hex"), { mode: 0o600, flag: "wx" });
    try {
      fs.linkSync(tmp, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (readId(file) === undefined) fs.renameSync(tmp, file);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * The file name of this worktree's catch log: a random id kept beside the log. A log that is deleted (an uninstall)
 * takes its id with it, so the next log writes a new file and the old one's counts stay. `undefined` when this log has
 * no id yet, which means it has no file in the ledger. With `create` the id is made.
 */
function ownFile(paths: CodePlumbPaths, create = false): string | undefined {
  const file = path.join(paths.logsDir, "ledger-id");
  if (create && readId(file) === undefined) makeId(file);
  const id = readId(file);
  return id === undefined ? undefined : `${id}.json`;
}

function readRows(file: string): DriftCountRow[] {
  try {
    const rows = DriftCountRowSchema.array().parse(JSON.parse(fs.readFileSync(file, "utf8")));
    return rows.filter((r) => (LOCAL_EVENTS as readonly string[]).includes(r.event));
  } catch {
    return []; // missing, or not a file a send wrote
  }
}

/**
 * The counts of one month for this repository on this machine: this worktree's catch log plus the rows every other
 * worktree left at its last send. In a workspace the one log holds several repos, so only this repo's entries count.
 */
export function repoCounts(input: {
  paths: CodePlumbPaths;
  team: LedgerTeam;
  month: string;
  install: string;
  entries: readonly CatchEntry[];
  rules?: Rules;
}): { own: LocalCounts; total: LocalCounts } {
  const { paths, team, month } = input;
  const entries =
    paths.workspace.file === null ? input.entries : input.entries.filter((e) => e.repo === paths.repo);
  const own = buildLocalCounts({
    month,
    install: input.install,
    entries,
    ...(input.rules === undefined ? {} : { rules: input.rules }),
  }) as LocalCounts;
  const dir = repoDir(paths, team);
  if (dir === undefined) return { own, total: own };
  let names: string[];
  try {
    names = fs.readdirSync(path.join(dir, month)).sort();
  } catch {
    return { own, total: own };
  }
  const mine = ownFile(paths);
  const others = names
    .filter((n) => FILE.test(n) && n !== mine)
    .flatMap((n) => readRows(path.join(dir, month, n)));
  const rows = finishRows([...own.rows, ...others], LIMITS.drift_rows) as LocalCounts["rows"];
  return { own, total: { ...own, rows } };
}

/** Writes this worktree's rows for a month: a temporary file renamed over the old one, so no reader sees half a file. */
export function writeLedger(
  paths: CodePlumbPaths,
  team: LedgerTeam,
  month: string,
  rows: readonly DriftCountRow[],
): void {
  const dir = repoDir(paths, team);
  if (dir === undefined) return;
  const name = ownFile(paths, true);
  if (name === undefined) throw new Error("the ledger id beside the catch log is not valid");
  const monthDir = path.join(dir, month);
  fs.mkdirSync(monthDir, { recursive: true, mode: 0o700 });
  const file = path.join(monthDir, name);
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Deletes the months before `oldest` (`YYYY-MM`) of this repository; the server takes none of them any more. */
export function pruneLedger(paths: CodePlumbPaths, team: LedgerTeam, oldest: string): void {
  const dir = repoDir(paths, team);
  if (dir === undefined) return;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (MONTH.test(name) && name < oldest)
        fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
  } catch {
    // nothing to delete, or another process is deleting it
  }
}
