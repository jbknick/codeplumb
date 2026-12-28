import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * The local catch log (spec section 14, #234): what each turn-end check caught and whether the agent fixed it.
 * A plain JSON-lines file in the logs dir; it never leaves the machine, and nothing here touches a network.
 */
export const CATCH_LOG = "catches.jsonl";
export const CATCH_LOG_OLD = "catches.1.jsonl";
/** The file is renamed to `catches.1.jsonl` once it passes this size (one old file is kept). */
export const CATCH_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** A key still open this long after it was caught, with no fix, is marked stale. */
export const CATCH_STALE_MS = 24 * 60 * 60 * 1000;

/**
 * The finding kinds map to `boundary`, `cycle`, `duplicate`, `suppression` and `import`; a new kind (`forbid`, `size`)
 * logs under its own name. `lint` is written by `codeplumb rules lint`, not by a hook.
 */
export type CatchCheck =
  | "boundary"
  | "cycle"
  | "duplicate"
  | "suppression"
  | "import"
  | "size"
  | "lint"
  | (string & {});
/** `disputed` is written when the agent disputes a finding (a later change); it is not part of a key's lifecycle and `summarize` skips it. */
export type CatchEvent = "caught" | "fixed" | "stale" | "disputed";

export interface CatchEntry {
  ts: string;
  /** First 16 hex of sha256 of the session id. */
  session: string;
  check: CatchCheck;
  key: string;
  path: string;
  event: CatchEvent;
  reprompted: boolean;
  /** Every file of a cycle; the cycle is fixed once any of them is re-checked and it is gone. */
  members?: string[];
  /** The id of the rule that fired (a forbid rule); absent for the built-in checks. */
  rule?: string;
  /** In a workspace, whose one log covers several repos: the name of the repo `path` is in. */
  repo?: string;
}

/** A file a Stop checked. A plain string is the path; in a workspace the repo is named too. */
export type CatchCheckedFile = string | { path: string; repo?: string };
/** A (check, path) pair a Stop did not evaluate, with the repo of the path in a workspace. */
export interface CatchNotRun {
  check: string;
  path: string;
  repo?: string;
}

/** A finding as the log sees it. */
export interface CatchInput {
  check: CatchCheck;
  path: string;
  /** What makes the finding the same finding next time: group pair, cycle file set, suppression text. */
  identity: string;
  /** The identity v0.15.0 gave this finding (group rule ids, not names); an open catch or waiver under it is the same one. */
  legacyIdentity?: string;
  reprompted: boolean;
  members?: string[];
  rule?: string;
  repo?: string;
}

const sha16 = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 16);

export const catchSession = (sessionId: string): string => sha16(sessionId);
export const catchKey = (check: string, filePath: string, identity: string): string =>
  sha16(`${check}\0${filePath}\0${identity}`);

/** True when the file is not empty and its last byte is not a newline (a write that was cut off). */
function endsMidLine(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } catch {
    return false; // no file yet, or one that cannot be read: the append decides
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Appends lines. Rotates first when the file is over the cap. Never throws (logging must not fail a hook): a failed
 * write is reported to `onError` (the hook passes one that writes a line to the hook log) and the entries are dropped.
 * A file whose last line was cut off (a killed process, a full disk) gets a newline first, so the cut line stays one
 * unreadable line and the new entries are not glued onto it.
 */
export function appendCatches(
  logsDir: string,
  entries: CatchEntry[],
  onError?: (message: string) => void,
): void {
  if (entries.length === 0) return;
  try {
    fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    const file = path.join(logsDir, CATCH_LOG);
    try {
      if (fs.statSync(file).size > CATCH_LOG_MAX_BYTES)
        fs.renameSync(file, path.join(logsDir, CATCH_LOG_OLD));
    } catch {
      // no file yet
    }
    const text = entries.map((e) => `${JSON.stringify(e)}\n`).join("");
    fs.appendFileSync(file, endsMidLine(file) ? `\n${text}` : text, { mode: 0o600 });
  } catch (err) {
    // fail open: the turn goes on, but the dropped entries are reported
    try {
      const why = err instanceof Error && "code" in err ? String((err as { code: unknown }).code) : "error";
      onError?.(
        `catch log not written (${why}): ${entries.length} entr${entries.length === 1 ? "y" : "ies"} dropped`,
      );
    } catch {
      // reporting must not fail either
    }
  }
}

function parseLines(file: string): CatchEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: CatchEntry[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const e = JSON.parse(line) as CatchEntry;
      if (typeof e.key === "string" && typeof e.ts === "string" && typeof e.event === "string") out.push(e);
    } catch {
      // a torn or foreign line is skipped
    }
  }
  return out;
}

/** The old file first, then the current one; `[]` when there is no log. Never throws. */
export function readCatches(logsDir: string, opts: { current?: boolean } = {}): CatchEntry[] {
  return [
    ...(opts.current ? [] : parseLines(path.join(logsDir, CATCH_LOG_OLD))),
    ...parseLines(path.join(logsDir, CATCH_LOG)),
  ];
}

/** Keys whose latest event is `caught`, with that entry. */
export function openCatches(entries: CatchEntry[]): Map<string, CatchEntry> {
  const open = new Map<string, CatchEntry>();
  for (const e of entries) {
    const id = `${e.session}\0${e.key}`;
    if (e.event === "disputed") continue;
    if (e.event === "caught") open.set(id, e);
    else open.delete(id);
  }
  return open;
}

/** Appends `stale` for every open key caught more than 24 h before `now`. Returns how many. */
export function markStale(logsDir: string, now: number = Date.now(), entries?: CatchEntry[]): number {
  const stale = [...openCatches(entries ?? readCatches(logsDir)).values()]
    .filter((e) => now - Date.parse(e.ts) > CATCH_STALE_MS)
    .map((e): CatchEntry => ({ ...e, ts: new Date(now).toISOString(), event: "stale" }));
  appendCatches(logsDir, stale);
  return stale.length;
}

/**
 * One Stop of `sessionId`. `found` are the findings of this check, `checked` the files it re-checked. An earlier
 * open key of this session whose file (in its repo) was re-checked and whose finding is gone is `fixed`; a finding with no open key
 * is `caught`; stale keys of every session are marked on the way. `notRun` names the (check, path) pairs this Stop did
 * not evaluate (the check was off, its rules or its input could not be read, or the file's code was as the turn began
 * and the check only looks at changed code): a gone finding of such a pair is not a fix, so its open key stays open.
 * Never throws.
 */
export function recordStop(
  logsDir: string,
  sessionId: string,
  found: CatchInput[],
  checked: Iterable<CatchCheckedFile>,
  now: number = Date.now(),
  onError?: (message: string) => void,
  notRun: Iterable<CatchNotRun> = [],
): void {
  try {
    const file = path.join(logsDir, CATCH_LOG);
    // Checked path -> the repos it was checked in (undefined outside a workspace).
    const checkedRepos = new Map<string, Set<string | undefined>>();
    for (const c of checked) {
      const { path: p, repo } = typeof c === "string" ? { path: c, repo: undefined } : c;
      const repos = checkedRepos.get(p) ?? new Set();
      checkedRepos.set(p, repos.add(repo));
    }
    const notRunKey = (check: string, p: string, repo: string | undefined): string =>
      `${check}\0${p}\0${repo ?? ""}`;
    const notRunSet = new Set([...notRun].map((n) => notRunKey(n.check, n.path, n.repo)));
    if (found.length === 0 && checkedRepos.size === 0) return;
    if (found.length === 0 && !fs.existsSync(file)) return;
    const session = catchSession(sessionId);
    const entries = readCatches(logsDir, { current: true });
    const ts = new Date(now).toISOString();
    const out: CatchEntry[] = [];
    const open = openCatches(entries);
    const keys = new Set<string>();
    for (const f of found) {
      keys.add(catchKey(f.check, f.path, f.identity));
      if (f.legacyIdentity !== undefined) keys.add(catchKey(f.check, f.path, f.legacyIdentity));
    }
    // A catch is fixed by a run that evaluated its check on one of its files (a cycle has several): a file checked
    // but listed as not run for this check does not count.
    const evaluated = (e: CatchEntry): boolean =>
      [e.path, ...(e.members ?? [])].some((p) =>
        [...(checkedRepos.get(p) ?? [])].some(
          (repo) =>
            (e.repo === undefined || repo === undefined || e.repo === repo) &&
            !notRunSet.has(notRunKey(e.check, p, repo)),
        ),
      );
    for (const [id, e] of open) {
      if (now - Date.parse(e.ts) > CATCH_STALE_MS) out.push({ ...e, ts, event: "stale" });
      else if (e.session === session && evaluated(e) && !keys.has(e.key))
        out.push({ ...e, ts, event: "fixed" });
      else continue;
      open.delete(id);
    }
    const seen = new Set<string>();
    for (const f of found) {
      const key = catchKey(f.check, f.path, f.identity);
      const legacy = f.legacyIdentity === undefined ? undefined : catchKey(f.check, f.path, f.legacyIdentity);
      if (
        seen.has(key) ||
        open.has(`${session}\0${key}`) ||
        (legacy !== undefined && open.has(`${session}\0${legacy}`))
      )
        continue;
      seen.add(key);
      out.push({
        ts,
        session,
        check: f.check,
        key,
        path: f.path,
        event: "caught",
        reprompted: f.reprompted,
        ...(f.members === undefined ? {} : { members: f.members }),
        ...(f.rule === undefined ? {} : { rule: f.rule }),
        ...(f.repo === undefined ? {} : { repo: f.repo }),
      });
    }
    appendCatches(logsDir, out, onError);
  } catch {
    // fail open
  }
}

export interface CatchCheckStats {
  check: string;
  caught: number;
  fixed: number;
  /** Percent of caught that were fixed, one decimal; 0 when nothing was caught. */
  fixRate: number;
  reprompted: number;
}
export interface CatchSummary {
  since: string | null;
  checks: CatchCheckStats[];
  total: { caught: number; fixed: number; fixRate: number; reprompted: number };
  firstCatch: string | null;
  topPaths: { path: string; caught: number }[];
}

/** Parses `7d`, `30d` or `all` into a start time (ms), or undefined for all. Throws on anything else. */
export function parseSince(s: string, now: number = Date.now()): number | undefined {
  if (s === "all") return undefined;
  const m = /^(\d+)d$/.exec(s);
  if (!m) throw new Error(`invalid --since "${s}": use 7d, 30d, all or <n>d`);
  return now - Number(m[1]) * 86_400_000;
}

const rate = (fixed: number, caught: number): number =>
  caught === 0 ? 0 : Math.round((fixed / caught) * 1000) / 10;

export function summarize(entries: CatchEntry[], since?: number): CatchSummary {
  const inWindow = entries.filter((e) => since === undefined || Date.parse(e.ts) >= since);
  const byCheck = new Map<string, CatchCheckStats>();
  const paths = new Map<string, number>();
  let firstCatch: string | null = null;
  for (const e of inWindow) {
    if (e.event === "stale" || e.event === "disputed") continue;
    let c = byCheck.get(e.check);
    if (!c) {
      c = { check: e.check, caught: 0, fixed: 0, fixRate: 0, reprompted: 0 };
      byCheck.set(e.check, c);
    }
    if (e.event === "fixed") c.fixed++;
    else {
      c.caught++;
      if (e.reprompted) c.reprompted++;
      paths.set(e.path, (paths.get(e.path) ?? 0) + 1);
      if (firstCatch === null || e.ts < firstCatch) firstCatch = e.ts;
    }
  }
  const checks = [...byCheck.values()].sort((a, b) => (a.check < b.check ? -1 : 1));
  for (const c of checks) c.fixRate = rate(c.fixed, c.caught);
  const caught = checks.reduce((n, c) => n + c.caught, 0);
  const fixed = checks.reduce((n, c) => n + c.fixed, 0);
  return {
    since: since === undefined ? null : new Date(since).toISOString(),
    checks,
    total: {
      caught,
      fixed,
      fixRate: rate(fixed, caught),
      reprompted: checks.reduce((n, c) => n + c.reprompted, 0),
    },
    firstCatch,
    topPaths: [...paths]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, 5)
      .map(([p, n]) => ({ path: p, caught: n })),
  };
}
