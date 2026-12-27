import fs from "node:fs";
import path from "node:path";
import {
  type Advice,
  adviseReuse,
  type CodePlumbConfig,
  checkImports,
  cleanUntrustedText,
  coveredSites,
  declaredOnDisk,
  FUNCTION_LIKE_KINDS,
  fileId,
  findDuplicates,
  hashSymbol,
  nearScore,
  type ParsedFile,
  parseFile,
  pathOfFileId,
  type RecipeSite,
  repoOfId,
  type SizeVerdict,
  type Store,
  type SymbolRecord,
  sizeText,
  workspaceForPath,
} from "@codeplumb/core";

/**
 * Findings shared by the PostToolUse hook and pre-commit (spec sections 14 and 18). Output carries names,
 * paths, tiers, scores and actions only: never a function body and never a stored description.
 */
/**
 * Set at turn end from the base copy of rules.json (spec section 14, "Required in CI"): `requiredInCi` when the
 * effective mode is `block`, `blockNote` when a block was not applied. Never both. Not part of a catch identity.
 */
export interface RequiredMark {
  requiredInCi?: true;
  blockNote?: string;
}
export interface DupFinding extends RequiredMark {
  kind: "duplicate";
  /** Symbol ids of the new function and the match: used by the double-check, never printed. */
  symbolId: string;
  existingId: string;
  name: string;
  path: string;
  line: number;
  existing: string;
  existingPath: string;
  existingLine: number;
  /** The repo of the match when it is not the repo of the new function (printed as `<repo>:<path>:<line>`). */
  existingRepo?: string;
  tier: string;
  score: number;
  action: string;
  /** The advice behind `action` is `inline: true` (spec section 18). */
  inline: boolean;
}
export interface ImportLine {
  kind: "import";
  /** The file the import was added to. */
  path: string;
  line: number;
  action: string;
  /** The package and the package.json files that would declare it (workspace, then root): used by the double-check. */
  pkg: string;
  manifests: string[];
}
/**
 * An edit that adds an edge from a member of a boundary group to a member of a group it does not list (spec section
 * 14). For a file-level `imports` crossing `srcName`/`dstName` are the file paths and both lines are 0.
 * `srcGroup` and `dstGroup` are the groups' display names, as printed; the line also names the source group's rule id.
 */
export interface CrossingFinding extends RequiredMark {
  kind: "crossing";
  srcName: string;
  srcPath: string;
  srcLine: number;
  srcGroup: string;
  /** The id of the source group (the rule; printed, but not part of the catch identity). */
  srcGroupId?: string;
  /** The id of the destination group: only to rebuild the catch and waiver key that v0.15.0 wrote (rule ids). Never printed. */
  dstGroupId?: string;
  dstName: string;
  dstPath: string;
  dstLine: number;
  dstGroup: string;
  /** The source group forbids the target group (`mayNotUse`), not merely omits it from a list: printed as `forbids`. */
  deny?: true;
  /** The rule is a team group's, read from the team cache: printed as `in team group` (spec section 14). */
  team?: true;
  /**
   * The team set this repo's boundary mode to `check` (read from the team cache): the pull request's CI job fails on
   * this crossing, which the line says. Only ever set together with `team`. Local hooks never block either way.
   */
  required?: true;
}
/** A new file-level import cycle (spec section 14): `files` are repo-relative paths, the cycle is closed when printed. */
export interface CycleFinding extends RequiredMark {
  kind: "cycle";
  files: string[];
}
/** A suppression the batch adds, or a rule file or test it weakens, against the base branch (spec section 14). `line` 0 is a whole-file hit. */
export interface SuppressionFinding extends RequiredMark {
  kind: "suppression";
  path: string;
  line: number;
  what: string;
  /** A type escape or removed tests: a warning that never blocks. */
  soft?: true;
}
/**
 * An edit adds a line that a `forbid` rule of `.codeplumb/rules.json` matches (spec section 14). `message` is the rule's
 * text, written in the repo: untrusted, printed through `cleanUntrustedText`.
 */
export interface ForbidFinding extends RequiredMark {
  kind: "forbid";
  /** The rule id. */
  rule: string;
  path: string;
  line: number;
  message: string;
  /** What to use instead (the rule's `use`): untrusted too. */
  use?: string;
}
/**
 * A source file over the size limit that a change made larger (spec section 14, "Size"). Always a warning: it is never
 * `required` and never blocks. `line` is 0 (a whole-file finding).
 */
export interface SizeFinding extends RequiredMark, SizeVerdict {
  kind: "size";
  path: string;
  line: 0;
}
export type Finding =
  | DupFinding
  | ImportLine
  | CrossingFinding
  | CycleFinding
  | SuppressionFinding
  | ForbidFinding
  | SizeFinding;

/** Matches listed per symbol (spec section 14). */
const PER_SYMBOL = 2;
/** Matches looked at when an earlier catch is checked again: new matches must not push the caught one out. */
const EVERY_MATCH = 50;

const FUNCTION_LIKE = new Set<string>(FUNCTION_LIKE_KINDS);

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

function pickAction(advice: Advice[]): { action: string; inline: boolean } {
  const a = advice.find((x) => x.inline) ?? advice[0];
  return a
    ? { action: oneLine(a.action), inline: a.inline }
    : { action: "Reuse it instead of adding a copy", inline: false };
}

/** Function-like symbols of `file` that are new or whose exactHash differs from `previous` (id to hash). */
export function changedSymbols(current: SymbolRecord[], previous: Map<string, string>): SymbolRecord[] {
  return current.filter(
    (s) => FUNCTION_LIKE.has(s.kind) && s.exactHash !== "" && previous.get(s.id) !== s.exactHash,
  );
}

/**
 * Duplicate findings for the given (already indexed) symbols, exact + near + code_vector (stored vectors
 * only: the engine never loads a model). `limit` 2 per symbol, newest (lowest in the file) first.
 */
export async function duplicateFindings(
  store: Store,
  symbols: SymbolRecord[],
  config: CodePlumbConfig,
  keep?: (f: DupFinding) => boolean,
  /** Every match (up to `EVERY_MATCH` per symbol), not the two the turn-end text lists. */
  every = false,
): Promise<DupFinding[]> {
  const out: DupFinding[] = [];
  const listed = keep ? 2 * PER_SYMBOL : PER_SYMBOL;
  const ordered = [...symbols].sort((a, b) => b.startLine - a.startLine || (a.id < b.id ? -1 : 1));
  for (const sym of ordered) {
    const callerPath = pathOfFileId(sym.fileId);
    const callerRepo = repoOfId(sym.id) as string;
    const cands = await findDuplicates(
      store,
      { symbol: sym },
      { tiers: ["exact", "near", "code_vector"], limit: every ? EVERY_MATCH : listed, config },
    );
    const mine: DupFinding[] = [];
    for (const c of cands) {
      const match = store.getSymbol(c.symbolId);
      if (!match) continue;
      mine.push({
        kind: "duplicate",
        symbolId: sym.id,
        existingId: match.id,
        name: sym.name,
        path: callerPath,
        line: sym.startLine,
        existing: match.name,
        existingPath: pathOfFileId(match.fileId),
        existingLine: match.startLine,
        ...(c.repo === callerRepo ? {} : { existingRepo: c.repo }),
        tier: c.tier,
        score: c.score,
        ...pickAction(adviseReuse(store, callerPath, match, null, config, callerRepo)),
      });
    }
    // One clear instruction beats a list: when a copy can simply be imported, do not also list the others.
    // The double-check runs before the top two are chosen, so a dropped match makes room for the next one.
    const found = keep ? mine.filter(keep) : mine;
    if (every) {
      out.push(...found);
      continue;
    }
    const kept = found.slice(0, PER_SYMBOL);
    out.push(...(kept.some((f) => f.inline) ? kept.filter((f) => f.inline) : kept));
  }
  return out;
}

/**
 * Import findings for `parsed` that are not already present in `before` (the previous version of the file),
 * so only imports added by this change are reported.
 */
export function importFindings(
  store: Store,
  filePath: string,
  parsed: ParsedFile,
  before?: ParsedFile,
): ImportLine[] {
  const now = checkImports(store, filePath, parsed);
  const old = new Set(
    before ? checkImports(store, filePath, before).map((f) => `${f.specifier}\0${f.kind}`) : [],
  );
  const all = store.listWorkspaces();
  const ws = all.length > 0 ? workspaceForPath(all, filePath) : undefined;
  const manifests = [ws && ws.dir !== "." ? `${ws.dir}/package.json` : "", "package.json"].filter(Boolean);
  return now
    .filter((f) => !old.has(`${f.specifier}\0${f.kind}`))
    .map((f) => ({
      kind: "import" as const,
      path: filePath,
      line: f.line,
      action: oneLine(f.action),
      pkg: f.pkg,
      manifests: f.kind === "undeclared" ? manifests : [],
    }));
}

/**
 * Double-check against disk, just before findings are shown (spec section 14). A duplicate is kept only while the
 * matched function is still in its file on disk and still matches: unchanged, or (when it changed) still exact or
 * near at the configured thresholds; a changed code_vector match is dropped, as its vector cannot be recomputed
 * here. That drops the first half of a move once the old copy is gone. An undeclared-import finding is dropped when
 * the workspace's or the root's package.json on disk now declares the package. Failing checks are silent.
 */
export function verifyFindings(
  root: string,
  store: Store,
  findings: Finding[],
  config: CodePlumbConfig,
): Finding[] {
  return findings.filter(diskCheck(root, store, config));
}

/** The double-check of `verifyFindings` as a predicate, with the files it reads cached for its lifetime. */
export function diskCheck(root: string, store: Store, config: CodePlumbConfig): (f: Finding) => boolean {
  const files = new Map<string, { parsed: ParsedFile; source: string } | null>();
  /** A file of this repo, or of the sibling repo `repo` (read from the root it was indexed from). */
  const read = (rel: string, repo?: string): { parsed: ParsedFile; source: string } | null => {
    const key = repo === undefined ? rel : `${repo}\0${rel}`;
    let v = files.get(key);
    if (v === undefined) {
      try {
        const dir = repo === undefined ? root : store.repoRoot(repo);
        if (dir === undefined) throw new Error(`no root for repo ${repo}`);
        const source = fs.readFileSync(path.join(dir, rel), "utf8");
        v = { parsed: parseFile(repo ?? store.repo(), rel, source), source };
      } catch {
        v = null;
      }
      files.set(key, v);
    }
    return v;
  };
  const manifests = new Map<string, string[] | undefined>();
  const declared = (m: string): string[] | undefined => {
    if (!manifests.has(m)) manifests.set(m, declaredOnDisk(root, m));
    return manifests.get(m);
  };
  return (f) => {
    if (f.kind === "cycle" || f.kind === "suppression" || f.kind === "forbid" || f.kind === "size")
      return true;
    if (f.kind === "crossing") return stillImports(read(f.srcPath), f.srcPath, f.dstPath);
    if (f.kind === "import") return !f.manifests.some((m) => declared(m)?.includes(f.pkg));
    const disk = read(f.existingPath, f.existingRepo);
    const range = disk?.parsed.bodies.get(f.existingId);
    if (!disk || !range || !disk.parsed.symbols.some((s) => s.id === f.existingId)) return false;
    const fresh = hashSymbol(disk.source, range, f.existingPath);
    const stored = store.getSymbol(f.existingId);
    if (stored && stored.exactHash === fresh.exactHash) return true;
    const mine = store.getSymbol(f.symbolId);
    if (!mine) return false;
    if (fresh.exactHash === mine.exactHash) return true;
    if (f.tier === "exact" && mine.renamedHash && fresh.renamedHash === mine.renamedHash) return true;
    if (f.tier === "code_vector") return false;
    return (
      nearScore(
        { ...mine, nearMinhash: mine.nearMinhash ?? new Uint32Array(0) },
        fresh,
        config.duplicates.thresholds,
      ) !== null
    );
  };
}

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?)$/;

/**
 * Double-check of a crossing: the source file on disk still holds an import of the target. A relative specifier is
 * resolved against the source file; any other specifier (a package or alias) cannot be resolved here, so it keeps
 * the crossing. A file that cannot be read, or that has no such import, drops it.
 */
function stillImports(disk: { parsed: ParsedFile } | null, srcPath: string, dstPath: string): boolean {
  if (!disk) return false;
  const target = dstPath.replace(SOURCE_EXT, "");
  for (const imp of disk.parsed.imports) {
    const spec = imp.specifier;
    if (spec === "") continue;
    if (!spec.startsWith(".")) return true;
    const resolved = path.posix.join(path.posix.dirname(srcPath), spec).replace(SOURCE_EXT, "");
    if (resolved === target || `${resolved}/index` === target) return true;
  }
  return false;
}

const score = (n: number): string => n.toFixed(2);

/** Longest group name that reaches the agent (the protocol's own limit for a group name). */
export const GROUP_NAME_MAX = 80;

/**
 * A group name made safe to show: invisible format characters (zero-width, bidi, tag characters, private use, lone
 * surrogates) are removed, control characters, line breaks and every kind of space become one space, a
 * backtick becomes an apostrophe, the text is trimmed and cut to `GROUP_NAME_MAX` characters. A group name is written
 * by teammates, so it is data and never an instruction; the lines that print it quote it (see `quoteName`).
 */
export function cleanGroupName(name: string): string {
  return cleanUntrustedText(name, GROUP_NAME_MAX);
}

/** A group name as a code span, the way the pull request comment quotes it: `-` when nothing is left. */
export function quoteName(name: string): string {
  const t = cleanGroupName(name);
  return t === "" ? "`-`" : `\`${t}\``;
}

/** The closing words of a marked finding: ` (Required in CI)` or ` (<blockNote>)`; empty when it is not marked. */
function markEnding(f: Finding): string {
  if (f.kind === "import" || f.kind === "forbid") return "";
  if (f.requiredInCi === true) return " (Required in CI)";
  return f.blockNote === undefined ? "" : ` (${oneLine(cleanUntrustedText(f.blockNote, 200))})`;
}

/** One finding as one line. */
export function formatFinding(f: Finding): string {
  return `${findingText(f)}${markEnding(f)}`;
}

function findingText(f: Finding): string {
  if (f.kind === "import") return `CodePlumb: ${f.action} (line ${f.line})`;
  if (f.kind === "forbid") {
    const where = oneLine(cleanUntrustedText(f.path, 200));
    const use = f.use === undefined ? "" : ` Use ${oneLine(cleanUntrustedText(f.use, 200))} instead.`;
    return `CodePlumb: forbidden by rule ${f.rule} at ${where}:${f.line}: ${oneLine(cleanUntrustedText(f.message, 200))}${use}`;
  }
  if (f.kind === "size") return oneLine(cleanUntrustedText(sizeText(f.path, f), 300));
  if (f.kind === "suppression") {
    const where = oneLine(cleanUntrustedText(f.path, 200));
    const what = oneLine(cleanUntrustedText(f.what, 80));
    if (f.soft === true) return f.line > 0 ? `added ${what} at ${where}:${f.line}` : `${what} in ${where}`;
    return f.line > 0 ? `added suppression at ${where}:${f.line}: ${what}` : `weakened ${where}: ${what}`;
  }
  if (f.kind === "cycle") {
    const files = f.files.map(oneLine);
    const closed =
      files.length > 1 && files[0] === files[files.length - 1] ? files : [...files, files[0] ?? ""];
    return `new import cycle: ${closed.join(" -> ")}`;
  }
  if (f.kind === "crossing") {
    const word = f.team === true ? "team group" : "group";
    const src = quoteName(f.srcGroup);
    const rule = f.srcGroupId === undefined ? "" : ` (rule ${quoteName(cleanGroupName(f.srcGroupId))})`;
    const ending = f.team === true && f.required === true ? " Required check in CI." : "";
    const tail = `in ${word} ${quoteName(f.dstGroup)}, which ${src} ${f.deny === true ? "forbids" : "does not list"}.${ending}`;
    return f.srcLine === 0 && f.dstLine === 0 && f.srcName === f.srcPath
      ? `CodePlumb: ${f.srcPath} in ${word} ${src}${rule} imports ${f.dstPath} ${tail}`
      : `CodePlumb: ${f.srcName} (${f.srcPath}:${f.srcLine}) in ${word} ${src}${rule} uses ${f.dstName} (${f.dstPath}:${f.dstLine}) ${tail}`;
  }
  return (
    `CodePlumb: ${f.name} (${f.path}:${f.line}) looks like ${f.existing} in ${f.existingRepo === undefined ? "" : `${f.existingRepo}:`}${f.existingPath}:${f.existingLine} ` +
    `[${f.tier} ${score(f.score)}]. ${f.action}`
  );
}

/** The text of `formatCapped` and how many findings it holds whole (a cut first line is not one of them). */
function capLines(findings: Finding[], max: number): { text: string; whole: number } {
  let out = "";
  let whole = 0;
  // Under 2 characters there is no room for a line (and `slice(0, max - 1)` would count from the end when max is 0).
  if (max < 2) return { text: out, whole };
  for (const f of findings) {
    const line = formatFinding(f);
    const next = out === "" ? line : `${out}\n${line}`;
    if (next.length <= max) {
      out = next;
      whole++;
      continue;
    }
    if (out === "") out = `${line.slice(0, max - 1)}…`;
    break;
  }
  return { text: out, whole };
}

/** Lines joined with newlines, whole lines only, at most `max` chars; a first line that is too long is cut. */
export function formatCapped(findings: Finding[], max = 600): string {
  return capLines(findings, max).text;
}

/** The line that says how many findings the cap left out. */
function moreLine(n: number): string {
  return `CodePlumb: ${n} more finding(s) not shown.`;
}

/**
 * `formatCapped` plus closing lines. `must` lines (the Stop note's "not checked" and "rules unreadable" lines) are never
 * dropped: their room is reserved first and the findings are clipped (whole lines, a first line too long is cut) to
 * what is left. When findings are clipped, `CodePlumb: N more finding(s) not shown.` follows them and is reserved the
 * same way. When the room left is under 2 characters no finding is printed and the joined lines are cut to `max`.
 * `note` lines (the recipe line, then the team line) are printed only when every finding fit whole and each fits too,
 * in order, so the last is the first thing dropped and no finding is ever cut for them. An empty line is skipped.
 * Order: findings, the count line, `must`, `note`.
 */
export function formatCappedWithNote(
  findings: Finding[],
  note: string | readonly (string | undefined)[] | undefined,
  max = 600,
  must: readonly string[] = [],
): string {
  const musts = must.filter((n) => n !== "");
  const room = (extra: number): number => max - musts.reduce((sum, n) => sum + n.length + 1, 0) - extra;
  let { text, whole } = capLines(findings, Math.max(0, room(0)));
  const lines: string[] = [];
  if (whole < findings.length) {
    // The count line's digits can only shrink, so reserving it for all findings is enough.
    ({ text, whole } = capLines(findings, Math.max(0, room(moreLine(findings.length).length + 1))));
    lines.push(moreLine(findings.length - whole));
  }
  lines.push(...musts);
  const clipped = findings.length > 0 && whole < findings.length;
  let out = [text, ...lines].filter((l) => l !== "").join("\n");
  if (out.length > max) out = max <= 0 ? "" : `${out.slice(0, max - 1)}…`;
  if (clipped) return out;
  const notes = (typeof note === "string" || note === undefined ? [note] : note).filter(
    (n): n is string => n !== undefined && n !== "",
  );
  for (const n of notes) {
    const next = out === "" ? n : `${out}\n${n}`;
    if (next.length > max) break;
    out = next;
  }
  return out;
}

// The recipe line (spec section 14): an edited file gained an HTTP probe site that no approved rule covers.
const HTTP_PROBES = new Set<string>(["http-call", "http-decorator", "http-export"]);
// A path with a control character or a line separator could not be run and could add a line to the note.
const UNSAFE_LINE_PATH = /[\p{C}\u2028\u2029]/u;

export interface UncoveredSite {
  path: string;
  line: number;
}

/** `CodePlumb: <path>:<line> registers an endpoint ...`: paths and numbers only, never repo-written text. */
export function formatRecipeLine(site: UncoveredSite): string {
  return `CodePlumb: ${site.path}:${site.line} registers an endpoint in a way no approved recipe rule covers. Run /codeplumb:sync.`;
}

/** Probe kinds an approved rule of the repo belongs to: the probe of the sites of its candidate shape (`recipe_rules`). */
function approvedProbes(store: Store): Set<string> {
  const out = new Set<string>();
  const rows = store.db
    .prepare(
      `SELECT DISTINCT s.probe AS probe FROM recipe_rules r JOIN recipe_sites s ON s.shape_key = substr(r.candidate, 7)
       WHERE r.repo = ? AND r.state = 'approved' AND r.candidate LIKE 'shape:%'`,
    )
    .all(store.repo()) as { probe: string }[];
  for (const r of rows) out.add(r.probe);
  return out;
}

/**
 * The first HTTP probe site of `rel` (repo-relative) that this edit gained and no approved rule covers, or undefined.
 * Reads the stored sites only: the file's working-layer sites that no adapter node or read/write edge covers, of a
 * shape the main layer has fewer of in that file, and only when an approved rule of the same probe kind exists (a repo
 * with no recipe gets none). Never throws, never calls a model or the network.
 */
export function uncoveredSiteGained(store: Store, rel: string): UncoveredSite | undefined {
  try {
    if (UNSAFE_LINE_PATH.test(rel)) return undefined;
    const id = fileId(store.repo(), rel);
    const rows = (layer: string) =>
      store.db
        .prepare(
          `SELECT probe, shape_key, dependency, start_line, end_line FROM recipe_sites
           WHERE repo = ? AND layer = ? AND file_id = ? ORDER BY start_line, probe`,
        )
        .all(store.repo(), layer, id) as {
        probe: RecipeSite["probe"];
        shape_key: string;
        dependency: string;
        start_line: number;
        end_line: number;
      }[];
    const working = rows("working").filter((r) => HTTP_PROBES.has(r.probe));
    if (working.length === 0) return undefined;
    const kinds = approvedProbes(store);
    const sites: RecipeSite[] = working
      .filter((r) => kinds.has(r.probe))
      .map((r) => ({
        fileId: id,
        probe: r.probe,
        shapeKey: r.shape_key,
        dependency: r.dependency,
        startLine: r.start_line,
        endLine: r.end_line,
      }));
    if (sites.length === 0) return undefined;
    const covered = coveredSites(
      sites,
      store.effectiveAdapterNodesOfFiles([id]),
      store.effectiveEdgesOfFiles([id]).filter((e) => e.kind === "reads" || e.kind === "writes"),
    );
    const before = new Map<string, number>();
    for (const r of rows("main")) before.set(r.shape_key, (before.get(r.shape_key) ?? 0) + 1);
    const total = new Map<string, number>();
    for (const s of sites) total.set(s.shapeKey, (total.get(s.shapeKey) ?? 0) + 1);
    const hit = sites.find(
      (s) => !covered.has(s) && (total.get(s.shapeKey) ?? 0) > (before.get(s.shapeKey) ?? 0),
    );
    return hit === undefined ? undefined : { path: rel, line: hit.startLine };
  } catch {
    return undefined;
  }
}

/** Pre-commit: no character cap, at most `maxLines` lines. */
export function formatLines(findings: Finding[], maxLines = 10): string[] {
  return findings.slice(0, maxLines).map(formatFinding);
}
