import fs from "node:fs";
import path from "node:path";
import {
  activeWaivers,
  addedWaivers,
  BASELINE_FILE,
  type Baseline,
  type BaseReader,
  baselineGrowth,
  baseReader,
  catchKey,
  cleanUntrustedText,
  cycleComponents,
  effectiveImports,
  ensureDataDir,
  fileId,
  formatReason,
  GATE_GIT_TIMEOUT_MS,
  hashSymbol,
  heal,
  IGNORE_FILE,
  inBaseline,
  indexRepo,
  isIndexable,
  loadConfig,
  newCyclePaths,
  openStore,
  parseBaseline,
  parseFile,
  parseWaivers,
  pathOfFileId,
  readOverlay,
  refreshWorking,
  reportableHits,
  resetStaleStore,
  resolveExplicitBase,
  resolvePaths,
  WAIVERS_FILE,
  type Waiver,
  waiverFor,
  withDetachedCheckout,
} from "@codeplumb/core";
import { crossingFindings } from "../hooks/boundaries.js";
import { catchInput } from "../hooks/catchLog.js";
import { type CrossingFinding, type Finding, formatFinding } from "../hooks/findings.js";
import { type CheckContext, checkContext, checkFile, closeContext } from "../hooks/postToolUse.js";
import { git } from "../hooks/staged.js";
import { suppressionFindings } from "../hooks/suppressions.js";
import { modeOf } from "./levels.js";
import { firstProblem, loadPolicy, type Policy } from "./policy.js";
import { type CheckItem, failedSarif, levelOf, toSarif } from "./sarif.js";
import {
  addedGlobItems,
  policyIgnoreGlobs,
  uncheckedItem,
  uncheckedMode,
  uncheckedReason,
} from "./unchecked.js";

/** `check` is not a hook: a slow start of the pattern runner must not skip rules in CI. */
const CHECK_PATTERN_STARTUP_MS = 10_000;

export interface CheckOptions {
  /** Print none of the `check:` stderr lines (ignored waivers, bad baseline or waivers file). For callers that only read the report. */
  quiet?: boolean;
  /** Test seam: the clock, for waiver expiry. Default: now. */
  now?: Date;
  /** Branch, tag or commit to compare with. Default: the turn-end check's base (`check.base`, else main/master). */
  base?: string;
  /** The commit whose policy files are read, taken exactly (no merge-base). Default: the resolved base commit. */
  policyFrom?: string;
  /** Check exactly these files (paths relative to `cwd`) instead of the files that differ from the base. */
  files?: string[];
  /** Test seam: replaces the base-side crossing lookup (`baseCrossingKeys`). */
  baseKeys?: (
    paths: ReturnType<typeof resolvePaths>,
    baseRef: string,
    files: string[],
    groups: CheckContext["groups"],
  ) => Promise<Set<string>>;
}

export interface CheckReport {
  /** The base commit the files were compared with. */
  base: string;
  /** The commit the policy (rules, waivers, baseline) was read from. */
  policy: string;
  /** The files that were checked, repo-relative, in path order. */
  files: string[];
  /** Findings that are new and block (`mode: "block"`, `status: "new"`): the run exits 1 when this is not 0. */
  blocking: number;
  /** Findings the ratchet baseline already had; they are not in `findings`. */
  existing: number;
  existingBy: { cycles: number; duplicates: number };
  /** Findings a waiver covers; they stay in `findings` with status `waived`. */
  waived: number;
  findings: CheckItem[];
  /** Set when rules.json at the policy commit was invalid (nothing blocks). Not part of the JSON output. */
  rulesError?: string;
  /** False when there is no rules.json at the policy commit (advisory). Absent on a failed run. */
  policyFound?: boolean;
  /** True when the policy commit was named with `--policy-from`; only then does the text output say it found none. */
  policyNamed?: boolean;
  /** Set on a run that failed open: one line saying why. */
  failed?: string;
}

const ref12 = (r: string): string => r.slice(0, 12);

/** A usage error (bad `--base`, a file outside the repo): `codeplumb check` exits 2. */
export class CheckUsageError extends Error {}

/** An internal error of a run: the command fails open (exit 0) and reports what was computed before it. */
export class CheckFailure extends Error {
  constructor(
    readonly cause: unknown,
    readonly partial: { base?: string; policy?: string },
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

/** One line (at most 200 characters) for an error message, as the reports and stderr print it. */
export const oneLine = (err: unknown): string =>
  cleanUntrustedText(err instanceof Error ? err.message : String(err), 200)
    .replace(/[\r\n]+/g, " ")
    .trim();

const CHECK_OF: Record<string, string> = { import: "undeclared-import" };
const MAX_MESSAGE = 600;

const lineOf = (f: Finding): number => {
  const n = f.kind === "crossing" ? f.srcLine : f.kind === "cycle" ? 0 : f.line;
  return Math.max(1, n);
};

/** Maps a turn-end finding to a report item; the key is the catch-log key of the finding (#234). */
export function toItem(f: Finding): CheckItem {
  const c = catchInput(f);
  const check = CHECK_OF[c.check] ?? c.check;
  return {
    rule: `codeplumb/${check}`,
    check,
    path: c.path,
    line: lineOf(f),
    message: cleanUntrustedText(formatFinding(f), MAX_MESSAGE),
    ...(f.kind === "forbid" && f.use !== undefined ? { use: cleanUntrustedText(f.use, 200) } : {}),
    key: catchKey(c.check, c.path, c.identity),
    ...(c.legacyIdentity === undefined ? {} : { legacyKey: catchKey(c.check, c.path, c.legacyIdentity) }),
    mode: "warn",
    status: "new",
  };
}

/**
 * A git call of the gate. One that times out, or exits with a status not in `answers`, throws "<what> failed", so the
 * run is reported as failed and never as one with nothing to report.
 */
function gateGit(
  root: string,
  args: string[],
  what: string,
  answers: number[] = [0],
): ReturnType<typeof git> {
  const r = git(root, args, GATE_GIT_TIMEOUT_MS);
  if (r.status === null || !answers.includes(r.status)) throw new Error(`${what} failed`);
  return r;
}

/**
 * The files that differ from the base, and the renames among them (old to new path). Rename detection is asked for
 * explicitly (`-M`), so the result does not depend on the user's `diff.renames` setting. A renamed file is listed
 * under both names: the old path then reaches the suppression check, which ignores it when the new path is a test.
 */
function listChanged(root: string, base: string): { files: string[]; moves: Map<string, string> } {
  const out = (args: string[], what: string): string[] =>
    gateGit(root, args, what).out.toString("utf8").split("\0");
  const files = new Set<string>();
  const moves = new Map<string, string>();
  const parts = out(
    ["diff", "--name-status", "-M", "-z", "--diff-filter=ACMRTD", base],
    `git diff against ${ref12(base)}`,
  );
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++] ?? "";
    if (status === "") continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = parts[i++] ?? "";
      const to = parts[i++] ?? "";
      if (to === "") continue;
      files.add(to);
      if (status.startsWith("R") && from !== "") {
        files.add(from);
        moves.set(from, to);
      }
    } else {
      const p = parts[i++] ?? "";
      if (p !== "") files.add(p);
    }
  }
  const untracked = out(["ls-files", "--others", "--exclude-standard", "-z"], "git ls-files");
  for (const p of untracked) if (p !== "") files.add(p);
  return { files: [...files].sort(), moves };
}

/** True when something is at `abs`, a symbolic link whose target is missing included. */
const present = (abs: string): boolean => {
  try {
    fs.lstatSync(abs);
    return true;
  } catch {
    return false;
  }
};

/** True when the tree of `ref` has a symbolic link at `rel`. */
const linkAt = (root: string, ref: string, rel: string): boolean =>
  gateGit(root, ["--literal-pathspecs", "ls-tree", ref, "--", rel], "git ls-tree")
    .out.toString("utf8")
    .startsWith("120000 ");

/** Repo-relative form of a `--files` entry (relative to `cwd`); a CheckUsageError when it is outside the repo. */
function relativeTo(root: string, cwd: string, p: string): string {
  const rel = path.relative(root, path.resolve(cwd, p));
  const parts = rel.split(path.sep);
  if (rel === "" || parts[0] === ".." || path.isAbsolute(rel))
    throw new CheckUsageError(`${p} is not inside the repository`);
  return parts.join("/");
}

/**
 * `codeplumb check` (spec section 14): the turn-end checks over the files that differ from the base. The files are
 * indexed into the working layer (the same refresh every query command does), each is checked with `checkFile`
 * against the functions and imports the base had, then new import cycles are looked up. Read-only apart from that
 * index refresh; it does not write the catch log (it is not a hook turn).
 */
export async function runCheck(cwd: string, opts: CheckOptions = {}): Promise<CheckReport> {
  const seen: { base?: string; policy?: string } = {};
  try {
    return await runChecks(cwd, opts, seen);
  } catch (err) {
    if (err instanceof CheckUsageError) throw err;
    throw new CheckFailure(err, seen);
  }
}

async function runChecks(
  cwd: string,
  opts: CheckOptions,
  seen: { base?: string; policy?: string },
): Promise<CheckReport> {
  const paths = resolvePaths(cwd);
  const root = paths.root;
  let explicit: string | undefined;
  if (opts.base !== undefined) {
    explicit = resolveExplicitBase(root, opts.base, GATE_GIT_TIMEOUT_MS);
    if (explicit === undefined) throw new CheckUsageError(`unknown base ref: ${opts.base}`);
  }
  const base = baseReader(root, explicit ?? loadConfig(paths).check?.base, GATE_GIT_TIMEOUT_MS);
  if (base.ref === undefined)
    throw new CheckUsageError("no base to compare with: the repository has no commit");
  const baseRef = base.ref;
  seen.base = baseRef;
  let policyRef = baseRef;
  if (opts.policyFrom !== undefined) {
    // Exit 1 is `rev-parse --verify` for "no such commit": a usage error, unlike a git that fails.
    const sha = opts.policyFrom.startsWith("-")
      ? ""
      : gateGit(
          root,
          ["rev-parse", "--verify", "--quiet", `${opts.policyFrom}^{commit}`],
          "git rev-parse",
          [0, 1],
        )
          .out.toString("utf8")
          .trim();
    if (sha === "") throw new CheckUsageError(`unknown policy ref: ${opts.policyFrom}`);
    policyRef = sha;
  }
  const policy = loadPolicy(root, policyRef);
  seen.policy = policy.ref;
  if (policy.rulesError !== undefined) process.stderr.write(`${policy.rulesError}\n`);

  resetStaleStore(paths);
  ensureDataDir(paths);
  await heal(paths, { gitTimeoutMs: GATE_GIT_TIMEOUT_MS });
  await refreshWorking(paths, { gitTimeoutMs: GATE_GIT_TIMEOUT_MS });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    const config = loadConfig(paths);
    const changed = opts.files === undefined ? listChanged(root, baseRef) : undefined;
    const files =
      opts.files !== undefined
        ? [...new Set(opts.files.map((p) => relativeTo(root, cwd, p)))].sort()
        : (changed?.files ?? []);
    const rules = policy.rules;
    const checks = rules.checks;
    // Which changed files are left out is policy: the ignore list of the policy commit, not the working tree's.
    const ignore = policyIgnoreGlobs(policy.read(IGNORE_FILE));
    if (ignore.error !== undefined && opts.quiet !== true)
      process.stderr.write(`check: ${ignore.error}; no ignore glob counts\n`);
    const policyConfig = { ...config, ignored: ignore.globs };
    // The same suppression lookup the hook uses; it resolves the base itself, so give it this run's base.
    const supp = suppressionFindings(
      root,
      { ...policyConfig, check: { ...config.check, base: baseRef } }, // the policy's ignore list: the head cannot quiet its own hits
      changed?.moves,
      checks.suppressions === "off", // the switch comes from the policy commit, not the base
      base,
    );
    // A cast that only moved between files of the change is no hit, however many files it has.
    supp.changeSet?.(files, files.length);
    // One git call for what the base has at the changed paths; each file is then read once.
    base.lookUp([...files, IGNORE_FILE]);
    // The index is the tree as it is, not the base, so the main layer cannot say which crossings are new: every
    // crossing of a changed function or an imported file is collected, then the ones the base already had are
    // dropped (below), from a temporary index of the base commit.
    const ctx = {
      ...checkContext(
        paths,
        store,
        config,
        checks,
        supp,
        rules,
        (m) => {
          if (opts.quiet !== true) process.stderr.write(`check: ${m}\n`);
        },
        CHECK_PATTERN_STARTUP_MS,
      ),
      allEdges: true,
    };
    const movedFrom = new Map([...(changed?.moves ?? [])].map(([from, to]) => [to, from]));
    const unchecked: CheckItem[] = [];
    const unparsedMode = uncheckedMode(rules, ctx.groups.required === true);
    const found: Finding[] = [];
    const sources: string[] = [];
    // Changed files the base does not have: a finding in one of them cannot be in any baseline.
    const added = new Set<string>();
    try {
      for (const rel of files) {
        if (!present(path.join(root, rel))) {
          // Deleted: only the suppression check applies (a removed test file counts, spec section 14).
          found.push(...supp(rel));
          continue;
        }
        const from = movedFrom.get(rel) ?? rel;
        const why = uncheckedReason(root, rel, config, policyConfig, {
          path: from,
          text: () => base.read(from),
          isLink: (p) => linkAt(root, baseRef, p),
        });
        if (why !== undefined) unchecked.push(uncheckedItem(unparsedMode, rel, why));
        if (!isIndexable(rel, policyConfig)) {
          // A file the ignore list excludes: its type escapes and removed tests are not reported (the others are).
          found.push(...reportableHits(supp(rel), rel, true));
          continue;
        }
        // A renamed file is compared with its old copy: its forbid matches are new only if the old copy lacked them.
        const text = base.read(from);
        if (text === undefined) added.add(rel);
        const baseline: Record<string, string> = {};
        if (text !== undefined) {
          const pf = parseFile(store.repo(), rel, text);
          for (const s of pf.symbols) {
            const body = pf.bodies.get(s.id);
            if (body) baseline[s.id] = hashSymbol(text, body, rel).exactHash;
          }
        }
        const r = await checkFile(ctx, rel, baseline, { before: { text }, beforePath: from });
        // Team groups are findings like any other here; there is no per-turn cap.
        found.push(...r.found, ...r.foundTeam);
        sources.push(rel);
      }
    } finally {
      closeContext(ctx);
    }
    // The baseline of the policy commit, and whether it makes cycles a component check (below).
    const baselineText = policy.read(BASELINE_FILE);
    const baselineRead = parseBaseline(baselineText);
    if (baselineRead.error !== undefined && opts.quiet !== true)
      process.stderr.write(`check: ${baselineRead.error}; cycles and duplicates only warn\n`);
    const baseline: Baseline = baselineRead.baseline;
    // An invalid baseline cannot say which cycles and duplicates are old, so the gate cannot judge them: they are
    // still reported, but as warnings and do not block for this run, unless the finding is in a file the pull request
    // adds (no baseline can hold it).
    const baselineBad = baselineRead.error !== undefined;
    if (checks.cycles !== "off" && sources.length > 0) {
      const repo = store.repo();
      const ids = sources.map((p) => fileId(repo, p));
      if (baselineText !== undefined || checks.cycles === "block") {
        // Every cycle that holds a changed file, keyed by the whole component, so the baseline can say which are old.
        for (const c of cycleComponents(effectiveImports(store), ids))
          found.push({ kind: "cycle", files: c.map(pathOfFileId) });
      } else {
        for (const cycle of newCyclePaths(store, ids)) found.push({ kind: "cycle", files: cycle });
      }
    }
    const kept = await dropExistingCrossings(found, paths, store, baseRef, sources, ctx.groups, opts);
    // checks.crossings "off" switches off crossings of overlay and rules.json groups; a team group has no switch.
    const live = kept.filter((f) => f.kind !== "crossing" || f.team === true || checks.crossings !== "off");
    const items = live.map((f): CheckItem => {
      const item = toItem(f);
      const m = modeOf(item, f, rules);
      const inAdded = f.kind === "cycle" ? f.files.some((x) => added.has(x)) : added.has(item.path);
      if (
        baselineBad &&
        (item.check === "cycle" || item.check === "duplicate") &&
        m.mode === "block" &&
        !inAdded
      )
        return {
          ...item,
          mode: "warn",
          note: "baseline.json is invalid, so this finding is a warning and does not block",
        };
      return { ...item, mode: m.mode, ...(m.note === undefined ? {} : { note: m.note }) };
    });
    items.push(...unchecked, ...addedGlobItems(root, unparsedMode, config, policyConfig, ref12(policy.ref)));
    // The ratchet: a cycle or duplicate the baseline holds is existing, not a finding.
    const existingBy = { cycles: 0, duplicates: 0 };
    const fresh = items.filter((i) => {
      if (!inBaseline(baseline, i.check, i.key)) return true;
      if (i.check === "cycle") existingBy.cycles++;
      else existingBy.duplicates++;
      return false;
    });
    // Policy files as the HEAD commit has them (never the working tree: the Action writes files there before the gate).
    const head = baseReader(root, "HEAD", GATE_GIT_TIMEOUT_MS);
    const waivers = waiversOf(policy, head, opts.quiet === true);
    const counting = countingWaivers(waivers.base, opts);
    let waived = 0;
    const findings = fresh.map((i): CheckItem => {
      const w = waiverFor(counting, i.check, i.key, i.legacyKey);
      if (w === undefined) return i;
      waived++;
      return { ...i, status: "waived", note: `waived until ${w.expires}: ${formatReason(w.reason)}` };
    });
    findings.push(...policyFindings(policy, head, root, baseline, waivers.added));
    return reportOf(baseRef, policy, files, findings, existingBy, waived, opts.policyFrom !== undefined);
  } finally {
    store.close();
  }
}

/** The saved rules.json in the working tree. Only validated for a warning, never used as policy. */
const readSaved = (root: string, rel: string): string | undefined => {
  try {
    return fs.readFileSync(path.join(root, rel), "utf8");
  } catch {
    return undefined;
  }
};

/** The waivers added at the HEAD commit (`head`) over the policy commit's file (`base`); the line for a bad head is written here. */
function waiversOf(
  policy: Policy,
  headFiles: BaseReader,
  quiet: boolean,
): { base: Waiver[]; added: Waiver[] } {
  const base = parseWaivers(policy.read(WAIVERS_FILE));
  if (base.error !== undefined && !quiet) process.stderr.write(`check: ${base.error}; no waiver counts\n`);
  const head = parseWaivers(headFiles.read(WAIVERS_FILE));
  if (head.error !== undefined && !quiet)
    process.stderr.write(`check: ${head.error}; added waivers ignored\n`);
  return {
    base: base.waivers,
    added: head.error === undefined ? addedWaivers(base.waivers, head.waivers) : [],
  };
}

/**
 * The waivers that count: the policy commit's that have not expired. A waiver the HEAD commit adds never counts, so
 * it only shows up as a `waiver added` finding until its pull request is merged. Each ignored base waiver is one
 * stderr line.
 */
function countingWaivers(base: Waiver[], opts: CheckOptions): Waiver[] {
  const active = activeWaivers(base, opts.now ?? new Date());
  if (opts.quiet !== true)
    for (const i of active.ignored) process.stderr.write(`check: waiver ${i.key} ignored: ${i.why}\n`);
  return active.active;
}

const policyItem = (file: string, identity: string, message: string): CheckItem => ({
  rule: "codeplumb/policy",
  check: "policy",
  path: file,
  line: 1,
  message,
  key: catchKey("policy", file, identity),
  mode: "warn",
  status: "new",
});

/** Warnings for the changes a pull request makes to the policy files the gate reads from the policy commit. */
function policyFindings(
  policy: Policy,
  headFiles: BaseReader,
  root: string,
  baseline: Baseline,
  added: Waiver[],
): CheckItem[] {
  const out: CheckItem[] = [];
  const rulesFile = ".codeplumb/rules.json";
  const headRules = headFiles.read(rulesFile);
  if (headRules !== policy.read(rulesFile))
    out.push(
      policyItem(rulesFile, "rules", `rules changed: the gate used the rules of ${ref12(policy.ref)}`),
    );
  if (headFiles.read(IGNORE_FILE) !== policy.read(IGNORE_FILE))
    out.push(
      policyItem(
        IGNORE_FILE,
        "ignore",
        `ignore list changed: the gate used the list of ${ref12(policy.ref)}`,
      ),
    );
  const headProblem = headRules === undefined ? undefined : firstProblem(headRules);
  if (headProblem !== undefined)
    out.push(
      policyItem(
        rulesFile,
        "rules-invalid",
        `rules invalid: ${rulesFile} at HEAD does not parse as rules (${cleanUntrustedText(headProblem, 200).replace(/\s+/g, " ")}); fix it before it becomes policy`,
      ),
    );
  // The saved file in the working tree is only validated, never used: in CI it is the pull request's own head, so the
  // gate's rules stay those of the policy commit. A hand edit that does not parse is named so it is not a silent no-op.
  const saved = readSaved(root, rulesFile);
  if (saved !== undefined && saved !== headRules) {
    const savedProblem = firstProblem(saved);
    if (savedProblem !== undefined)
      out.push(
        policyItem(
          rulesFile,
          "saved-rules-invalid",
          `saved rules invalid: ${rulesFile} in the working tree does not parse as rules (${cleanUntrustedText(savedProblem, 200).replace(/\s+/g, " ")}); the gate does not read it`,
        ),
      );
  }
  for (const w of added)
    out.push(
      policyItem(
        WAIVERS_FILE,
        `waiver:${w.key}`,
        `waiver added: ${w.key} (${w.check}), expires ${w.expires}: ${formatReason(w.reason)}; does not count until its pull request is merged to the base branch`,
      ),
    );
  const head = parseBaseline(headFiles.read(BASELINE_FILE));
  const grew = baselineGrowth(baseline, head.error === undefined ? head.baseline : baseline);
  if (grew.cycles.length + grew.duplicates.length > 0)
    out.push(
      policyItem(
        BASELINE_FILE,
        "baseline",
        `baseline changed: +${grew.cycles.length} cycle(s), +${grew.duplicates.length} duplicate(s)`,
      ),
    );
  return out;
}

/** The report for `findings`: blocking counts the new findings whose mode is `block`. */
function reportOf(
  base: string,
  policy: Policy,
  files: string[],
  findings: CheckItem[],
  existingBy: { cycles: number; duplicates: number },
  waived: number,
  policyNamed: boolean,
): CheckReport {
  return {
    base,
    policy: policy.ref,
    files,
    blocking: findings.filter((i) => levelOf(i) === "error").length,
    existing: existingBy.cycles + existingBy.duplicates,
    existingBy,
    waived,
    findings,
    policyFound: policy.rulesFound,
    policyNamed,
    ...(policy.rulesError === undefined ? {} : { rulesError: policy.rulesError }),
  };
}

/** The report of a run that failed open: whatever was computed before the error, else null and empty. */
export function failedReport(reason: string, partial: { base?: string; policy?: string } = {}): CheckReport {
  return {
    base: partial.base ?? "",
    policy: partial.policy ?? "",
    files: [],
    blocking: 0,
    existing: 0,
    existingBy: { cycles: 0, duplicates: 0 },
    waived: 0,
    findings: [],
    failed: reason,
  };
}

const crossingKey = (f: CrossingFinding): string =>
  JSON.stringify([f.srcPath, f.srcName, f.dstPath, f.dstGroup]);

/**
 * The keys (source file, source symbol name, target file, target group) of the crossings the base commit already
 * had in `files`. The base is checked out detached into a temporary directory and only `files` are indexed there
 * into a temporary store; both are removed afterwards. Throws when the checkout or the index fails.
 */
export async function baseCrossingKeys(
  paths: ReturnType<typeof resolvePaths>,
  baseRef: string,
  files: string[],
  groups: CheckContext["groups"],
): Promise<Set<string>> {
  return withDetachedCheckout(paths, baseRef, async (tmp) => {
    await indexRepo(tmp, { layer: "main", files, singleRepo: true, runIndexers: false, precise: false });
    const store = openStore(tmp.dbPath, { overlayPath: tmp.overlayPath, repo: tmp.repo });
    try {
      const keys = new Set<string>();
      const sets = [groups.local, groups.team].filter((g): g is NonNullable<typeof g> => g !== undefined);
      for (const rel of files) {
        const changed = store.effectiveSymbols({ fileId: fileId(store.repo(), rel) });
        for (const g of sets)
          for (const f of crossingFindings(store, changed, [rel], { groups: g, allEdges: true }))
            keys.add(crossingKey(f));
      }
      return keys;
    } finally {
      store.close();
    }
  });
}

/**
 * Drops the crossings the base commit already had, so only the ones the diff adds are reported. When the base cannot
 * be indexed, prints one stderr line and keeps every crossing.
 */
async function dropExistingCrossings(
  found: Finding[],
  paths: ReturnType<typeof resolvePaths>,
  store: ReturnType<typeof openStore>,
  baseRef: string,
  sources: string[],
  groups: CheckContext["groups"],
  opts: CheckOptions,
): Promise<Finding[]> {
  const crossings = found.filter((f): f is CrossingFinding => f.kind === "crossing");
  if (crossings.length === 0) return found;
  // The changed files and what they import (depth 1), plus the targets of the crossings; others cannot matter.
  const wanted = new Set<string>(sources);
  const repo = store.repo();
  for (const rel of sources)
    for (const e of store.effectiveEdges({ src: fileId(repo, rel), kind: ["imports"] }))
      wanted.add(pathOfFileId(e.dst));
  for (const f of crossings) wanted.add(f.dstPath);
  try {
    // Groups kept only in the user's overlay.db are not in the base's temporary store, so hand them over.
    const baseGroups = { ...groups, local: groups.local ?? readOverlay(store).groups };
    const keys = await (opts.baseKeys ?? baseCrossingKeys)(paths, baseRef, [...wanted].sort(), baseGroups);
    return found.filter((f) => f.kind !== "crossing" || !keys.has(crossingKey(f)));
  } catch (err) {
    const why = cleanUntrustedText(err instanceof Error ? err.message : String(err), 200);
    process.stderr.write(`check: base index unavailable (${why}); crossings may include existing ones\n`);
    return found;
  }
}

export function formatText(r: CheckReport): string {
  if (r.failed !== undefined) return "";
  const f = r.files.length;
  const head =
    r.findings.length === 0 && r.existing === 0
      ? `CodePlumb check: no findings in ${f} file(s); policy from ${ref12(r.policy)}.`
      : `CodePlumb check: ${r.findings.length} finding(s), ${r.blocking} blocking, ${r.existing} existing, ${r.waived} waived, in ${f} file(s); policy from ${ref12(r.policy)}.`;
  const lines = r.findings.flatMap((i) => {
    const blocking = levelOf(i) === "error" ? " (blocking)" : i.status === "waived" ? " (waived)" : "";
    const out = [
      `${cleanUntrustedText(i.path, MAX_MESSAGE)}:${i.line}: [${i.check}]${blocking} ${i.message}`,
    ];
    // A waived note holds a code span (its reason went through formatReason); cleaning it again would drop the backticks.
    if (i.note !== undefined)
      out.push(`  ${i.status === "waived" ? i.note : cleanUntrustedText(i.note, MAX_MESSAGE)}`);
    return out;
  });
  const none =
    r.policyNamed === true && r.policyFound === false
      ? [`no policy found at ${ref12(r.policy)}: advisory`]
      : [];
  return `${[head, ...none, ...lines].join("\n")}\n`;
}

export function formatJson(r: CheckReport): string {
  const failed = r.failed !== undefined;
  const orNull = (v: string): string | null => (v === "" ? null : v);
  const body = {
    ...(failed ? { failed: r.failed } : {}),
    base: failed ? orNull(r.base) : r.base,
    policy: failed ? orNull(r.policy) : r.policy,
    files: r.files,
    blocking: r.blocking,
    existing: r.existing,
    existingBy: r.existingBy,
    waived: r.waived,
    ...(r.policyFound === undefined ? {} : { policyFound: r.policyFound }),
    findings: r.findings.map((i) => ({
      rule: i.rule,
      check: i.check,
      path: i.path,
      line: i.line,
      message: i.message,
      ...(i.use === undefined ? {} : { use: i.use }),
      key: i.key,
      level: levelOf(i),
      status: i.status,
      ...(i.note === undefined ? {} : { note: i.note }),
    })),
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}

export function formatSarif(r: CheckReport, version: string): string {
  const doc = r.failed === undefined ? toSarif(r.findings, version) : failedSarif(version, r.failed);
  return `${JSON.stringify(doc, null, 2)}\n`;
}
