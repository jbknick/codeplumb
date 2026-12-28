import {
  CATCH_STALE_MS,
  type CatchCheckedFile,
  type CatchEntry,
  type CatchInput,
  type CatchNotRun,
  catchKey,
  catchSession,
  openCatches,
  readCatches,
  recordStop,
} from "@codeplumb/core";
import type { Finding } from "./findings.js";
import { logHook } from "./log.js";

const CHECKS: Record<string, string> = { crossing: "boundary" };
const BLOCKING = new Set(["crossing", "cycle", "duplicate", "suppression", "forbid"]);

/** Keys that change without the finding changing (a line number moves when code above it does). */
const VOLATILE = new Set([
  "line",
  "srcLine",
  "dstLine",
  "existingLine",
  "action",
  "requiredInCi",
  "blockNote",
  "srcGroupId",
  "dstGroupId",
]);

/** Stable text of the fields that say what a finding is. Any new kind works: its non-volatile fields are used. */
function identity(f: Finding): string {
  const o = f as unknown as Record<string, unknown>;
  switch (f.kind) {
    case "crossing":
      return `${f.srcGroup}>${f.dstGroup}:${f.srcPath}>${f.dstPath}`;
    case "cycle":
      return [...f.files].sort().join("|");
    case "duplicate":
      return `${f.name}:${f.existingPath}:${f.existing}`;
    case "import":
      return `${f.path}:${f.pkg}`;
    case "forbid":
      return f.rule;
    case "size":
      // The counts change with every edit; the file is the finding.
      return f.path;
    default:
      return JSON.stringify(
        Object.keys(o)
          .filter((k) => !VOLATILE.has(k))
          .sort()
          .map((k) => [k, o[k]]),
      );
  }
}

function pathOf(f: Finding): string {
  const o = f as unknown as Record<string, unknown>;
  if (f.kind === "crossing") return f.srcPath;
  if (f.kind === "cycle") return [...f.files].sort()[0] ?? "";
  if (f.kind === "import") return f.path;
  for (const k of ["path", "file", "srcPath"]) if (typeof o[k] === "string") return o[k] as string;
  return "";
}

export function catchInput(f: Finding): CatchInput {
  return {
    check: CHECKS[f.kind] ?? f.kind,
    path: pathOf(f),
    identity: identity(f),
    // v0.15.0 keyed a crossing on the rule ids; a catch or waiver under that key is the same one.
    ...(f.kind === "crossing" && f.srcGroupId !== undefined && f.dstGroupId !== undefined
      ? { legacyIdentity: `${f.srcGroupId}>${f.dstGroupId}:${f.srcPath}>${f.dstPath}` }
      : {}),
    reprompted: BLOCKING.has(f.kind),
    ...(f.kind === "cycle" ? { members: [...f.files].sort() } : {}),
    // The twin's file too, so deleting it can close the catch. A sibling repo's path means nothing in this one.
    ...(f.kind === "duplicate" && f.existingRepo === undefined ? { members: [f.path, f.existingPath] } : {}),
    ...(f.kind === "forbid" ? { rule: f.rule } : {}),
  };
}

/**
 * The session's open catches of the checks that look only at changed code (duplicate, boundary): a Stop that touches
 * one of their files checks them again before it may close them. Stale ones are left to `recordStop`.
 */
export function openChangedCodeCatches(
  logsDir: string,
  sessionId: string,
  now: () => number = Date.now,
): CatchEntry[] {
  const session = catchSession(sessionId);
  return [...openCatches(readCatches(logsDir, { current: true })).values()].filter(
    (e) =>
      e.session === session &&
      (e.check === "duplicate" || e.check === "boundary") &&
      // The clock is read only when there is a catch to date: `now` may be the caller's deadline clock.
      now() - Date.parse(e.ts) <= CATCH_STALE_MS,
  );
}

/** True when `f` is the finding of one of the catches in `open`. */
export function isCaught(f: Finding, open: readonly CatchEntry[]): boolean {
  const c = catchInput(f);
  const keys = [c.identity, c.legacyIdentity]
    .filter((i): i is string => i !== undefined)
    .map((i) => catchKey(c.check, c.path, i));
  return open.some((e) => keys.includes(e.key));
}

/** The session `codeplumb rules lint` records under: it has none of its own. */
export const LINT_CATCH_SESSION = "rules-lint";

/**
 * One run of `codeplumb rules lint` -> catch log, check `lint`. `checked` are the files every linter that should have
 * checked did: a finding of one of them that is gone is `fixed`.
 */
export function logLintRun(
  logsDir: string,
  findings: readonly { path: string; id: string }[],
  checked: readonly string[],
  repo?: string,
): void {
  const inRepo = repo === undefined ? {} : { repo };
  recordStop(
    logsDir,
    LINT_CATCH_SESSION,
    findings.map((f) => ({
      check: "lint",
      path: f.path,
      identity: f.id,
      rule: f.id,
      reprompted: false,
      ...inRepo,
    })),
    checked.map((path) => ({ path, ...inRepo })),
  );
}

/** Turn-end check -> catch log (#234). Cheap and fail-open: `recordStop` never throws. */
export function logCatches(
  logsDir: string,
  sessionId: string,
  findings: Finding[],
  checked: CatchCheckedFile[],
  now?: number,
  /** The (check, path) pairs this Stop did not evaluate: an open catch of them is not marked fixed. */
  notRun: readonly CatchNotRun[] = [],
  /** In a workspace, the repo a finding is in. */
  repoOf: (f: Finding) => string | undefined = () => undefined,
): void {
  try {
    recordStop(
      logsDir,
      sessionId,
      findings.map((f) => {
        const repo = repoOf(f);
        return repo === undefined ? catchInput(f) : { ...catchInput(f), repo };
      }),
      checked,
      now,
      (message) => logHook({ logsDir }, "stop", message),
      notRun,
    );
  } catch {
    // fail open
  }
}
