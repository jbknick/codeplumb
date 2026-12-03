import fs from "node:fs";
import path from "node:path";
import {
  type Advice,
  adviseReuse,
  type CodePlumbConfig,
  checkImports,
  cleanUntrustedText,
  declaredOnDisk,
  FUNCTION_LIKE_KINDS,
  findDuplicates,
  hashSymbol,
  nearScore,
  type ParsedFile,
  parseFile,
  pathOfFileId,
  repoOfId,
  type Store,
  type SymbolRecord,
  workspaceForPath,
} from "@codeplumb/core";

/**
 * Findings shared by the PostToolUse hook and pre-commit (spec sections 14 and 18). Output carries names,
 * paths, tiers, scores and actions only: never a function body and never a stored description.
 */
export interface DupFinding {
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
  line: number;
  action: string;
  /** The package and the package.json files that would declare it (workspace, then root): used by the double-check. */
  pkg: string;
  manifests: string[];
}
/**
 * An edit that adds an edge from a member of a boundary group to a member of a group it does not list (spec section
 * 14). For a file-level `imports` crossing `srcName`/`dstName` are the file paths and both lines are 0.
 * `srcGroup` and `dstGroup` are the groups' display names, as printed.
 */
export interface CrossingFinding {
  kind: "crossing";
  srcName: string;
  srcPath: string;
  srcLine: number;
  srcGroup: string;
  dstName: string;
  dstPath: string;
  dstLine: number;
  dstGroup: string;
  /** The rule is a team group's, read from the team cache: printed as `in team group` (spec section 14). */
  team?: true;
  /**
   * The team set this repo's boundary mode to `check` (read from the team cache): the pull request's CI job fails on
   * this crossing, which the line says. Only ever set together with `team`. Local hooks never block either way.
   */
  required?: true;
}
export type Finding = DupFinding | ImportLine | CrossingFinding;

/** Matches listed per symbol (spec section 14). */
const PER_SYMBOL = 2;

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
): Promise<DupFinding[]> {
  const out: DupFinding[] = [];
  const ordered = [...symbols].sort((a, b) => b.startLine - a.startLine || (a.id < b.id ? -1 : 1));
  for (const sym of ordered) {
    const callerPath = pathOfFileId(sym.fileId);
    const callerRepo = repoOfId(sym.id) as string;
    const cands = await findDuplicates(
      store,
      { symbol: sym },
      { tiers: ["exact", "near", "code_vector"], limit: keep ? 2 * PER_SYMBOL : PER_SYMBOL, config },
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
    const kept = (keep ? mine.filter(keep) : mine).slice(0, PER_SYMBOL);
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

/** One finding as one line. */
export function formatFinding(f: Finding): string {
  if (f.kind === "import") return `CodePlumb: ${f.action} (line ${f.line})`;
  if (f.kind === "crossing") {
    const word = f.team === true ? "team group" : "group";
    const src = quoteName(f.srcGroup);
    const ending = f.team === true && f.required === true ? "Required check in CI." : "Warn only.";
    const tail = `in ${word} ${quoteName(f.dstGroup)}, which ${src} does not list. ${ending}`;
    return f.srcLine === 0 && f.dstLine === 0 && f.srcName === f.srcPath
      ? `CodePlumb: ${f.srcPath} in ${word} ${src} imports ${f.dstPath} ${tail}`
      : `CodePlumb: ${f.srcName} (${f.srcPath}:${f.srcLine}) in ${word} ${src} uses ${f.dstName} (${f.dstPath}:${f.dstLine}) ${tail}`;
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

/**
 * `formatCapped` plus one closing `note` line (the Stop note's team line). The note is printed only when every
 * finding fit whole and the note fits too, so it is the first thing dropped and no finding is ever cut for it.
 */
export function formatCappedWithNote(findings: Finding[], note: string | undefined, max = 600): string {
  const { text, whole } = capLines(findings, max);
  if (note === undefined || note === "" || whole < findings.length) return text;
  const next = text === "" ? note : `${text}\n${note}`;
  return next.length <= max ? next : text;
}

/** Pre-commit: no character cap, at most `maxLines` lines. */
export function formatLines(findings: Finding[], maxLines = 10): string[] {
  return findings.slice(0, maxLines).map(formatFinding);
}
