export const STATUSES = ["PASS", "WARN", "FAIL", "SKIP"] as const;
export type Status = (typeof STATUSES)[number];

/** One harness x check line of the doctor report. */
export interface CheckResult {
  harness: string;
  check: string;
  status: Status;
  detail: string;
  /** The command that fixes a WARN or FAIL; doctor prints it and never runs it. */
  fix?: string;
  /** A pinned command from a fixed table that the doctor skill may run after the user approves it; the CLI never runs it. */
  install?: Install;
}

export interface Install {
  command: string[];
  /** The registry the command downloads from (npm, proxy.golang.org, nuget, rustup). */
  source: string;
  /** Inspectable official project URL so the user can review what will be installed. */
  url?: string;
  approxMb?: number;
  /** Tools the command itself needs on PATH. */
  needs?: string[];
}

export const pass = (harness: string, check: string, detail: string): CheckResult => ({
  harness,
  check,
  status: "PASS",
  detail,
});
export const skip = (harness: string, check: string, detail: string): CheckResult => ({
  harness,
  check,
  status: "SKIP",
  detail,
});
export const warn = (
  harness: string,
  check: string,
  detail: string,
  fix?: string,
  install?: Install,
): CheckResult => ({
  harness,
  check,
  status: "WARN",
  detail,
  ...(fix ? { fix } : {}),
  ...(install ? { install } : {}),
});
export const fail = (harness: string, check: string, detail: string, fix?: string): CheckResult => ({
  harness,
  check,
  status: "FAIL",
  detail,
  ...(fix ? { fix } : {}),
});

/** Control characters and newlines become spaces: config text and paths are data, never terminal output. */
const plain = (s: string): string =>
  [...s].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c)).join("");

/** One line per harness x check: `PASS    claude       hooks  detail` (a fix goes after the detail). */
export function formatReport(results: readonly CheckResult[]): string {
  const hw = Math.max(0, ...results.map((r) => r.harness.length));
  const cw = Math.max(0, ...results.map((r) => r.check.length));
  const lines = results.map((r) =>
    `${r.status.padEnd(4)}  ${r.harness.padEnd(hw)}  ${r.check.padEnd(cw)}  ${plain(r.detail)}${r.fix ? ` Fix: ${plain(r.fix)}` : ""}`.trimEnd(),
  );
  return `${lines.join("\n")}\n`;
}

/** 1 when any check FAILed, else 0. */
export const exitCodeOf = (results: readonly CheckResult[]): 0 | 1 =>
  results.some((r) => r.status === "FAIL") ? 1 : 0;

export interface DoctorJson {
  ok: boolean;
  results: readonly CheckResult[];
}

/** The report as `--json` prints it: two-space indent, trailing newline. */
export const reportJson = (results: readonly CheckResult[]): string =>
  `${JSON.stringify({ ok: exitCodeOf(results) === 0, results } satisfies DoctorJson, null, 2)}\n`;
