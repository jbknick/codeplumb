import { type CatchInput, recordStop } from "@codeplumb/core";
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
    ...(f.kind === "forbid" ? { rule: f.rule } : {}),
  };
}

/** Turn-end check -> catch log (#234). Cheap and fail-open: `recordStop` never throws. */
export function logCatches(
  logsDir: string,
  sessionId: string,
  findings: Finding[],
  checked: string[],
  now?: number,
  /** The (check, path) pairs this Stop did not evaluate: an open catch of them is not marked fixed. */
  notRun: readonly { check: string; path: string }[] = [],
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
