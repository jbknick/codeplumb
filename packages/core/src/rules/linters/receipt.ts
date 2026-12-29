/**
 * What `codeplumb rules lint --changed` leaves for the Stop hook (spec section 14, "Lint receipts"): per linted file
 * its content hash and what the run said. It lives in the data dir and never in the repository.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { LintRule } from "../schema.js";
import type { LinterInventory } from "./inventory.js";

/** Receipts kept, the newest ones. */
export const LINT_RECEIPTS_KEPT = 50;

/** `unavailable`: no linter said anything about the file, so nothing is asked for that content again. */
export type LintReceiptResult = "clean" | "findings" | "unavailable";

export interface LintReceipt {
  version: 1;
  /** The repo of a workspace the files are in (`CodePlumbPaths.repo`). */
  repo: string;
  /** `lintStateHash` when the run started. */
  hash: string;
  files: Record<string, { content: string; result: LintReceiptResult }>;
}

const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const dirOf = (dataDir: string): string => path.join(dataDir, "lint");

/** The hash of a file's content, or undefined when it cannot be read. */
export function lintContentHash(root: string, rel: string): string | undefined {
  try {
    return sha(fs.readFileSync(path.join(root, rel)));
  } catch {
    return undefined;
  }
}

/** One hash over the recorded lint rules and the config files of their linters. */
export function lintStateHash(root: string, rules: readonly LintRule[], inventory: LinterInventory): string {
  const tools = new Set<string>(rules.map((r) => r.tool));
  const configs = inventory.linters
    .filter((l) => tools.has(l.tool))
    .flatMap((l) => l.config.map((c) => [l.tool, c, lintContentHash(root, c) ?? ""]));
  const recorded = [...rules]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((r) => [r.id, r.tool, r.rule, r.files, r.message, r.examples ?? null]);
  return sha(JSON.stringify([recorded, configs]));
}

const receiptNames = (dir: string): string[] => {
  try {
    // The name starts with the time, so the order of names is the order of runs.
    return fs
      .readdirSync(dir)
      .filter((n) => /^\d{15}-[0-9a-f]{12}\.json$/.test(n))
      .sort();
  } catch {
    return [];
  }
};

/** Writes one receipt (mode 0600) and removes all but the newest `LINT_RECEIPTS_KEPT`. */
export function writeLintReceipt(dataDir: string, receipt: LintReceipt, now: number = Date.now()): void {
  const dir = dirOf(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${String(now).padStart(15, "0")}-${randomBytes(6).toString("hex")}.json`);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(receipt), { mode: 0o600 });
  fs.renameSync(tmp, file);
  for (const old of receiptNames(dir).slice(0, -LINT_RECEIPTS_KEPT))
    fs.rmSync(path.join(dir, old), { force: true });
}

/**
 * The newest result for each file and content among the receipts of `repo` made with the state `hash`. A receipt that
 * cannot be read is left out.
 */
export function lintResults(
  dataDir: string,
  repo: string,
  hash: string,
): (rel: string, content: string) => LintReceiptResult | undefined {
  const found = new Map<string, LintReceiptResult>();
  const dir = dirOf(dataDir);
  for (const name of receiptNames(dir)) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as LintReceipt;
      if (r.version !== 1 || r.repo !== repo || r.hash !== hash) continue;
      for (const [rel, f] of Object.entries(r.files)) found.set(`${rel}\0${f.content}`, f.result);
    } catch {
      // removed meanwhile, or not a receipt
    }
  }
  return (rel, content) => found.get(`${rel}\0${content}`);
}
