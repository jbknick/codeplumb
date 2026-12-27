import fs from "node:fs";
import path from "node:path";
import {
  baseReader,
  type Cast,
  type CodePlumbConfig,
  canHoldCasts,
  castChanges,
  detectSuppressions,
  GitError,
  IGNORE_FILE,
  ignoredThisTurn,
  isGeneratedPath,
  isTestFilePath,
  matchesAny,
  movedCasts,
  RULES_FILE,
  type Rules,
  RulesSchema,
  reportableHits,
} from "@codeplumb/core";
import type { SuppressionFinding } from "./findings.js";

/** The most files of one change read to find the casts that moved between them (the hook has 1,500 ms). */
export const MOVE_SCAN_MAX_FILES = 50;

/**
 * The turn-end suppression check (spec section 14): returns a per-file lookup of the suppressions the file adds and
 * the rule file or test it weakens, compared with the base branch (not HEAD), so a rule file edited in the same turn
 * cannot hide them. The base is resolved once, on the first file. Empty when `checks.suppressions` is `off` in the
 * BASE copy of rules.json (a missing or invalid base file counts as `warn`), so turning it off in the same turn
 * cannot hide anything; fails open (a git or read error finds nothing). `moves` (old to new repo-relative path, from a
 * Codex `apply_patch` rename) turns a gone test file into no finding when its new path is a test file that exists;
 * a move to a non-test name, or a moved file deleted again, still reports. The same map names the old path of a
 * moved file: the base copy of a file that was moved is read at that path (`baseOf`), so the hits, the removed tests
 * and the size check compare it with what it was, not with an empty file. The gate passes its own `gateReader`: the
 * lookup reads the base through it, and a git call that fails or times out then throws (`GitError`) instead of finding
 * nothing.
 */
export function suppressionFindings(
  root: string,
  config: CodePlumbConfig,
  moves?: ReadonlyMap<string, string>,
  /** The gate's policy commit already decided the `off` switch: use it instead of the base copy of rules.json. */
  switchOff?: boolean,
  gateReader?: ReturnType<typeof baseReader>,
): SuppressionLookup {
  let reader: ReturnType<typeof baseReader> | undefined;
  let off: boolean | undefined;
  // The files this lookup did not evaluate (no base, the check off, a base copy it could not read): a catch of theirs is not closed.
  const unreadable = new Set<string>();
  // The base copy of rules.json could not be read: remembered, so the run asks git once, not once per file.
  let rulesFailed = false;
  const baseOf = baseOfMoved(moves);
  // `text` undefined: the file is gone. Undefined: it is there and cannot be read, which is not a deletion.
  const readHead = (rel: string): { text: string | undefined } | undefined => {
    try {
      return { text: fs.readFileSync(path.join(root, rel), "utf8") };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? { text: undefined } : undefined;
    }
  };
  // A type escape or removed tests is a soft hit: not reported in a generated file or one the ignore list excludes.
  const isQuiet = (rel: string): boolean => isGeneratedPath(rel) || matchesAny(config.ignored ?? [], rel);
  // The files of the change, for the casts that only moved between them; matched once, when the first added cast asks.
  let change: { rels: readonly string[]; max: number } = { rels: [], max: 0 };
  let moved: Map<string, Cast[]> | undefined;
  const matchMoves = (from: ReturnType<typeof baseReader>): Map<string, Cast[]> => {
    const files = [];
    for (const rel of change.rels) {
      // A quiet file gives no cast away. A renamed file is compared under its new path, so its old one gives none
      // either: gone, or taken by a new file (the old base copy would count twice).
      if (!canHoldCasts(rel) || isQuiet(rel)) continue;
      const head = readHead(rel);
      if (
        head === undefined ||
        (moves?.has(rel) === true && (head.text === undefined || baseOf(rel) === rel))
      )
        continue;
      if (files.length >= change.max) break;
      const was = from.readOutcome(baseOf(rel));
      if (was.ok) files.push(castChanges(was.text, head.text, rel));
    }
    return movedCasts(files);
  };
  const lookup = ((rel: string) => {
    try {
      reader ??= gateReader ?? baseReader(root, config.check?.base);
      if (reader.ref === undefined) {
        unreadable.add(rel);
        return [];
      }
      if (off === undefined && !rulesFailed) {
        if (switchOff !== undefined) off = switchOff;
        else {
          // An unreadable base copy of rules.json is not a missing one: the switch is unknown, so nothing is found for
          // any file of the run (the failed read is remembered, not repeated).
          const r = reader.readOutcome(RULES_FILE);
          if (!r.ok) rulesFailed = true;
          else off = baseSwitchIsOff(r.text);
        }
      }
      if (rulesFailed || off === true) {
        unreadable.add(rel);
        return [];
      }
      const read = readHead(rel);
      if (read === undefined) {
        unreadable.add(rel);
        return [];
      }
      const head = read.text;
      if (head === undefined && movedToTest(root, rel, moves)) return [];
      // A base copy that cannot be read is not an absent one (a new file): that part finds nothing, as the check fails open.
      const baseCopy = reader.readOutcome(baseOf(rel));
      const baseIgnore = reader.readOutcome(IGNORE_FILE);
      if (!baseCopy.ok || !baseIgnore.ok) unreadable.add(rel);
      let came: Cast[] | undefined;
      if (change.rels.length > 1 && baseCopy.ok && castChanges(baseCopy.text, head, rel).added.length > 0) {
        moved ??= matchMoves(reader);
        came = moved.get(rel);
      }
      const hits = [
        ...(baseCopy.ok ? detectSuppressions(baseCopy.text, head, rel, came) : []),
        ...(baseIgnore.ok ? ignoredThisTurn(baseIgnore.text, readIgnoreHead(root), rel) : []),
      ];
      // A loosened limit is soft too, but a rules file is never quieted (`reportableHits`).
      return reportableHits(hits, rel, isQuiet(rel)).map((h) => ({
        kind: "suppression",
        path: rel,
        line: h.line,
        what: h.what,
        ...(h.soft === true ? { soft: true as const } : {}),
      }));
    } catch (err) {
      if (err instanceof GitError) throw err;
      return [];
    }
  }) as SuppressionLookup;
  // The base copy of a file, for the size check: the same reader, so the hook and `codeplumb check` agree. A renamed
  // file is read at its old path, as the suppression check does; a file the base has no copy of counts as new.
  lookup.baseOf = baseOf;
  lookup.changeSet = (rels, max = MOVE_SCAN_MAX_FILES) => {
    change = { rels, max };
    moved = undefined;
  };
  lookup.baseText = (rel) => {
    try {
      reader ??= gateReader ?? baseReader(root, config.check?.base);
      if (reader.ref === undefined) return undefined;
      const r = reader.readOutcome(baseOf(rel));
      return r.ok ? { text: r.text } : undefined;
    } catch (err) {
      if (err instanceof GitError) throw err;
      return undefined;
    }
  };
  // The files whose lookup did not evaluate them (see `unreadable` above): an earlier suppression catch of them is not closed.
  lookup.unreadable = (rel) => unreadable.has(rel);
  // How many files the base reader did not read because its one-by-one fallback ran into its cap.
  lookup.notCompared = () => reader?.notCompared() ?? 0;
  // One git call for the base copies of the rules file and of the files about to be looked up, not one each.
  lookup.prefetch = (rels) => {
    try {
      reader ??= gateReader ?? baseReader(root, config.check?.base);
      reader.prefetch([RULES_FILE, IGNORE_FILE, ...rels, ...rels.map(baseOf)]);
    } catch (err) {
      if (err instanceof GitError) throw err;
      // the lookups then read the files one by one
    }
  };
  // The base copy of rules.json, parsed, read at most once per lookup (spec section 14, "Required in CI").
  let rules: { value: Rules | undefined } | undefined;
  lookup.baseRules = () => {
    if (rules !== undefined) return rules.value;
    let value: Rules | undefined;
    try {
      reader ??= gateReader ?? baseReader(root, config.check?.base);
      if (reader.ref !== undefined) {
        const text = reader.read(RULES_FILE);
        const r = text === undefined ? undefined : RulesSchema.safeParse(JSON.parse(text));
        value = r?.success === true ? r.data : undefined;
      }
    } catch (err) {
      if (err instanceof GitError) throw err;
      value = undefined;
    }
    rules = { value };
    return value;
  };
  return lookup;
}

/** The path a file had at the base: where `moves` (old to new) says it came from, up to 8 hops; a swap of two files gives the other one; a longer cycle or chain gives `rel` itself. */
function baseOfMoved(moves: ReadonlyMap<string, string> | undefined): (rel: string) => string {
  if (moves === undefined || moves.size === 0) return (rel) => rel;
  const from = new Map<string, string>();
  for (const [old, now] of moves) if (old !== now) from.set(now, old);
  return (rel) => {
    let cur = rel;
    const seen = new Set([rel]);
    for (let hops = 0; hops < 8; hops++) {
      const prev = from.get(cur);
      if (prev === undefined) return cur;
      if (seen.has(prev)) return hops === 1 ? cur : rel; // a swap of two files gives the other one; a longer cycle, itself
      seen.add(prev);
      cur = prev;
    }
    return rel; // more than 8 hops
  };
}

/** True when `rel` was moved (through `moves`, up to 8 hops) to a test file that exists. */
function movedToTest(root: string, rel: string, moves: ReadonlyMap<string, string> | undefined): boolean {
  if (moves === undefined || !isTestFilePath(rel)) return false;
  let cur = rel;
  for (let i = 0; i < 8; i++) {
    const next = moves.get(cur);
    if (next === undefined) break;
    cur = next;
  }
  return cur !== rel && isTestFilePath(cur) && fs.existsSync(path.join(root, cur));
}

function readIgnoreHead(root: string): string | undefined {
  try {
    return fs.readFileSync(path.join(root, IGNORE_FILE), "utf8");
  } catch {
    return undefined;
  }
}

/** The per-file suppression lookup; `prefetch` is optional, and only saves git calls. */
export type SuppressionLookup = ((rel: string) => SuppressionFinding[]) & {
  prefetch?: (rels: readonly string[]) => void;
  /**
   * The files of the change being looked up. A cast one of them adds and another lost is then no hit; at most `max`
   * of them (default `MOVE_SCAN_MAX_FILES`) are read for that.
   */
  changeSet?: (rels: readonly string[], max?: number) => void;
  /** The path `rel` had at the base: its old path when it was moved, else `rel`. */
  baseOf?: (rel: string) => string;
  /** The base copy of `.codeplumb/rules.json`, or undefined (no base, no file, or it does not parse). */
  baseRules: () => Rules | undefined;
  /** True when the lookup of `rel` did not evaluate it: no base branch, the check off, or a base copy it could not read (the check then found nothing for it). */
  unreadable?: (rel: string) => boolean;
  /** How many files were not compared with the base because its reader could not read them (see `BASE_FALLBACK_MAX_READS`). */
  notCompared?: () => number;
  /**
   * The base copy of `rel` (`text` undefined: the base has no such file), or undefined when there is nothing to compare
   * with: no base, or a read that failed or timed out. The size check then does not run for the file, as it fails open.
   */
  baseText?: (rel: string) => { text: string | undefined } | undefined;
};

/** True when the base copy of rules.json sets `checks.suppressions` to `off`; missing or invalid counts as `warn`. */
function baseSwitchIsOff(text: string | undefined): boolean {
  if (text === undefined) return false;
  try {
    const r = RulesSchema.safeParse(JSON.parse(text));
    return r.success && r.data.checks.suppressions === "off";
  } catch {
    return false;
  }
}
