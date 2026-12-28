// The body of the pull request comment (issue #282). A summary built from `codeplumb review --json` and
// `codeplumb duplicates --since <base> --json`: the raw JSON is never posted. Every list has a cap, every line a
// length limit, and `buildComment` fits the whole body under `MAX_BODY` (GitHub refuses a body over 65,536
// characters), so the size is bounded whatever the input.
//
// Everything that comes from the reviewed repository (names, paths, notes) is untrusted text: it only ever appears
// inside a code span, with backticks, line breaks and table pipes neutralized, so a file name cannot add links,
// mentions, HTML or table cells to the comment.

import type { ChangeConsumers, Consumer, Impact, ReviewDiff } from "../../packages/core/src/index.js";
import type { FixEvidence } from "../../packages/core/src/team/fix.js";
import { cleanUntrustedText } from "../../packages/core/src/text/untrusted.js";
import type { DupCluster, DuplicatesResult } from "../../packages/explorer/src/index.js";
import { type ParsedChangeSetId, parseChangeSetId } from "../../packages/protocol/src/ids.js";
import type { BugOriginReport, Candidate } from "../../packages/protocol/src/origin.js";
import type { Overlap } from "./overlap.js";

/** Hidden first line of the comment; the script finds its earlier comment by it. */
export const MARKER = "<!-- codeplumb:pr-comment -->";
/** GitHub's limit for the body of an issue or pull request comment, in characters. */
export const GITHUB_COMMENT_LIMIT = 65_536;
/** The body is cut to fit this, which leaves room below GitHub's limit. */
export const MAX_BODY = 60_000;

/** What `codeplumb review <base>...<head> --json` prints (`impact` is null when there is no index). */
export type ReviewJson = ReviewDiff & { impact: Impact | null };
/** What `codeplumb duplicates --json` prints (the fields the comment reads). */
export type DuplicatesJson = Pick<DuplicatesResult, "summary" | "clusters">;

/**
 * One edge of `codeplumb team boundaries --json` (the fields of the CLI's `CrossingFinding` that the comment reads).
 * `srcLine` is 0 for an import. Group and symbol names are untrusted text.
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
  team?: true;
}

/**
 * One collision of `codeplumb team collisions --json` (the fields of the protocol's `Collision` that the Action reads).
 * Ids, node ids and the reason come from the server: they are untrusted.
 */
export interface CollisionFinding {
  a: string;
  b: string;
  tier: "direct" | "potential" | "reachable";
  nodes: string[];
  nodes_total: number;
  /** `true` when both change sets have one owner. */
  own?: boolean;
  /** The change set of the pair that should merge first, and why (`landFirst` in core). */
  land_first?: string;
  land_first_reason?: string;
}

/**
 * The input `landing-order`: `off` leaves the landing advice and the warning out; `block` runs the landing order step
 * only (landingOrder.ts), so the comment step does not run.
 */
export type LandingOrder = "off" | "warn" | "block";

/** What the comment says about the recipe: ids, paths and counts only (all untrusted text, shown in code spans). */
export interface RecipeState {
  state: "none" | "approved" | "stale" | "unapproved";
  approved: number;
  stale: number;
  unapproved: number;
  /** Whether the head lock verifies (drift has no changed rule and no failed example); null: could not be checked. */
  verifies: boolean | null;
  /** Rules whose lock hash differs between the base and the head. */
  changed: { rule_id: string; from: string; to: string }[];
  uncovered: { path: string; line: number; probe: string }[];
}

export interface CommentInput {
  review: ReviewJson;
  /** Null when the duplicate check could not run; `duplicatesError` then says why. */
  duplicates: DuplicatesJson | null;
  duplicatesError?: string;
  /** The recipe of the head commit (see `recipe.ts`). State `none`, or no approved rule: the radius is structural only. */
  recipe: RecipeState;
  /** Whether the workflow embedded code vectors (`embed: true`), which adds the code-vector tier. */
  embed: boolean;
  version?: string;
  /** What `codeplumb team boundaries --json` printed, when the Action has the team values; absent or null otherwise. */
  teamBoundaries?: { crossings: CrossingFinding[]; total: number } | null;
  /**
   * Set only when the repo's boundary mode is `check` and the check applies to this run: the `Team boundaries (n)`
   * section then opens with the status line, and is shown even when there is no crossing. Absent: the section is
   * what it always was (warn).
   */
  boundaryCheck?: "passed" | "failed";
  /**
   * The collisions of this pull request with the other open change sets, all tiers, the pull request's own number
   * (from the event) and the owners of the listed agent sessions; absent or none: no section.
   */
  collisions?: {
    list: CollisionFinding[];
    pr: number;
    owners?: ReadonlyMap<string, string>;
    landingOrder?: LandingOrder;
  } | null;
  /**
   * What the team server says about other repositories that call or serve this pull request's endpoints
   * (`codeplumb team cross-repo --json`, only for a repository that may see them); absent or empty: no section.
   */
  crossRepo?: CrossRepoLine[] | null;
  /**
   * Why the child did not check for removed routes (`large`: the store is too large, `slow`: the check took too long,
   * `many`: the pull request changes too many files); the section then ends with a line that says so. Absent: it was
   * checked, or there was nothing to check.
   */
  crossRepoSkipped?: "large" | "slow" | "many" | "unread" | "unfinished" | null;
  /** With `crossRepoSkipped`: a route may have been removed, so the note is printed even with no other line. */
  crossRepoUnchecked?: boolean;
  /** The other open pull requests that change the same files (`overlap.ts`); absent or empty: no section. */
  overlap?: Overlap[] | null;
  /** Whether the line about CodePlumb Team follows the overlap section (issue #431, the input `team-hint`, run.ts). */
  teamHint?: boolean;
  /** The gate's result (`gate.json` of the gate step, action/src/check.ts); absent or null: no gate section. */
  gate?: GateResult | null;
  /**
   * The possible causes of a pull request that looks like a fix (`origin.ts`): why it counts as a fix, and the CLI's report
   * or, with no report, the note of a shallow checkout. Absent or null (not a fix, or the step is off): no section.
   */
  origin?: { evidence: FixEvidence[]; report: BugOriginReport | null; note?: string } | null;
}

/**
 * One line of the cross-repo lookup. `role` is what the other repositories do with the endpoint (`calls` it or
 * `serves` it). Named (`repo`, `main`, `prs`) only for a private repository whose readers are its own; otherwise
 * counted (`repos`). `possible`: no match behind the line is certain. `removed` (a `calls` line only): the pull request
 * removes the endpoint, so the line says it "is removed here".
 */
export interface CrossRepoLine {
  role: "calls" | "serves";
  method: string;
  path: string;
  possible: boolean;
  repo?: string;
  main?: boolean;
  prs?: number[];
  repos?: number;
  removed?: true;
}

/** One blocking finding as the comment lists it. */
export interface GateBlockingFinding {
  path: string;
  line: number;
  check: string;
  message: string;
}

/** What the gate step hands to the comment step in `gate.json`. All text is untrusted. */
export interface GateResult {
  conclusion: "success" | "failure" | "neutral";
  title: string;
  blocking: number;
  warnings: number;
  existing: number;
  waived: number;
  /** The commit the policy was read from (the base commit). */
  policy: string;
  /** At most `GATE_LIST_MAX` blocking findings, in path then line order. */
  blockingFindings: GateBlockingFinding[];
  blockingMore: number;
  /** Distinct `block not applied:` notes. */
  notes: string[];
  /** Why the gate could not check, for a `neutral` result. */
  reason?: string;
  /** Whether the gate evaluated team boundaries in check mode (the server's mode is `check` and the workflow did not turn it off). */
  teamChecked?: boolean;
  /** The blocking team crossings the gate counted. */
  teamBlocking?: number;
  /** The approval line of a change to `.codeplumb/` (approval.ts): one line of markdown made with `code()`. */
  approval?: string;
}

/** The longest approval line `gate.json` carries and the comment shows. */
export const APPROVAL_LINE_MAX = 600;
/** The most blocking findings `gate.json` carries and the comment lists. */
export const GATE_LIST_MAX = 20;
/** The most notes the comment shows under "Not blocking yet". */
const GATE_NOTES_MAX = 10;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/** `gate.json` read defensively: null for anything that is not a well-formed `GateResult`. */
export function parseGateResult(text: string): GateResult | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const { conclusion, title, blocking, warnings, existing, waived, policy, blockingMore } = raw;
  if (conclusion !== "success" && conclusion !== "failure" && conclusion !== "neutral") return null;
  if (typeof title !== "string" || typeof policy !== "string") return null;
  if (![blocking, warnings, existing, waived, blockingMore].every(isCount)) return null;
  const list = raw.blockingFindings;
  const notes = raw.notes;
  if (!Array.isArray(list) || !Array.isArray(notes)) return null;
  const blockingFindings: GateBlockingFinding[] = [];
  for (const f of list.slice(0, GATE_LIST_MAX)) {
    if (
      !isRecord(f) ||
      typeof f.path !== "string" ||
      typeof f.check !== "string" ||
      typeof f.message !== "string" ||
      typeof f.line !== "number"
    )
      return null;
    blockingFindings.push({ path: f.path, line: f.line, check: f.check, message: f.message });
  }
  if (!notes.every((n) => typeof n === "string")) return null;
  return {
    conclusion,
    title,
    blocking: blocking as number,
    warnings: warnings as number,
    existing: existing as number,
    waived: waived as number,
    policy,
    blockingFindings,
    blockingMore: blockingMore as number,
    notes: notes as string[],
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
    ...(typeof raw.teamChecked === "boolean" ? { teamChecked: raw.teamChecked } : {}),
    ...(isCount(raw.teamBlocking) ? { teamBlocking: raw.teamBlocking } : {}),
    ...(typeof raw.approval === "string" && raw.approval.trim() !== ""
      ? { approval: raw.approval.replace(/[\r\n]+/g, " ").slice(0, APPROVAL_LINE_MAX) }
      : {}),
  };
}

/**
 * `### Gate`: the result of `codeplumb check` against the base commit's policy, the blocking findings and the notes of
 * rules whose block was not applied. Bounded (at most 20 findings and 10 notes, each in a code span), so it is never
 * dropped for size. Empty without a gate result.
 */
function gateSection(input: CommentInput): string {
  const gate = input.gate;
  if (!gate) return "";
  const lines = ["### Gate", ""];
  if (gate.conclusion === "neutral") {
    lines.push(
      `**Not checked:** CodePlumb could not check this pull request: ${code(gate.reason ?? "unknown error", FAILURE_MAX)}`,
    );
    return `${lines.join("\n")}\n`;
  }
  if (gate.conclusion === "failure") lines.push(`**Failed:** ${gate.blocking} blocking finding(s).`);
  else if (gate.title === "No findings") lines.push("**Passed:** no findings.");
  else lines.push(`**Passed:** no blocking findings (${gate.warnings} warnings).`);
  lines.push(
    "",
    `Policy from ${code(gate.policy.slice(0, 7))} (the base commit) · ${gate.existing} existing (baseline) · ${gate.waived} waived`,
  );
  if (gate.conclusion === "failure" && (gate.blockingFindings.length > 0 || gate.blockingMore > 0)) {
    lines.push("", "#### Blocking", "");
    for (const f of gate.blockingFindings.slice(0, GATE_LIST_MAX))
      lines.push(
        `- ${code(`${f.path}:${f.line}`)} ${code(`codeplumb/${f.check}`, CELL_MAX)}: ${code(f.message)}`,
      );
    if (gate.blockingMore > 0) lines.push(`- and ${gate.blockingMore} more`);
  }
  if (gate.approval !== undefined) lines.push("", "#### Approval", "", gate.approval);
  if (gate.notes.length > 0) {
    lines.push("", "#### Not blocking yet", "");
    for (const n of gate.notes.slice(0, GATE_NOTES_MAX)) lines.push(`- ${code(n)}`);
    if (gate.notes.length > GATE_NOTES_MAX) lines.push(`- and ${gate.notes.length - GATE_NOTES_MAX} more`);
  }
  return `${lines.join("\n")}\n`;
}

/** Caps per list; the rest is counted ("and N more"), never listed. */
export const CAPS = {
  riskReasons: 8,
  changedRows: 30,
  consumerChanges: 15,
  directPerChange: 10,
  potentialPerChange: 10,
  crossings: 10,
  teamPairs: 10,
  teamItemsPerPair: 3,
  summaryCrossings: 20,
  clusters: 15,
  membersPerCluster: 6,
  notes: 10,
  hubs: 3,
  recipeList: 5,
  overlaps: 10,
  overlapPaths: 3,
  collisions: 10,
  collisionNames: 3,
  crossRepo: 10,
  crossRepoPrs: 3,
  landingPrs: 3,
} as const;
const LINE_MAX = 200;
const CELL_MAX = 80;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function sanitize(text: string, max: number): string {
  return cleanUntrustedText(text, max);
}

/** Untrusted text as a code span: no backticks, no line breaks, cut to `max` characters. */
export function code(text: string, max = LINE_MAX): string {
  const t = sanitize(text, max);
  return t === "" ? "`-`" : `\`${t}\``;
}

/** `code` for a table cell: the pipe is escaped too. */
function cell(text: string): string {
  return code(text, CELL_MAX).replaceAll("|", "\\|");
}

const shortRef = (ref: string): string => (/^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 7) : ref);

/** The name of a node from its id: the symbol name, the file's path, or the id after its prefix. */
export function nameOfId(id: string): string {
  if (id.startsWith("sym:")) return id.slice(id.lastIndexOf("#") + 1);
  if (id.startsWith("file:")) {
    const rest = id.slice(id.indexOf(":", 5) + 1);
    return rest || id;
  }
  return id;
}

const locate = (path: string, line: number | null | undefined): string =>
  line === null || line === undefined ? path : `${path}:${line}`;

function consumerLine(c: Consumer): string {
  const via = c.via !== undefined ? ` via ${nameOfId(c.via)} (hop ${c.hop})` : "";
  const crosses = c.crosses.length > 0 ? `; crosses ${c.crosses.join(", ")}` : "";
  return `${c.name} (${c.kind}, ${locate(c.path, c.line)}) ${c.uses.join(", ")}${via}${crosses}`;
}

function kindsText(impact: Impact): string {
  const kinds = new Map<string, number>();
  for (const c of impact.changed) kinds.set(c.kind, (kinds.get(c.kind) ?? 0) + 1);
  return [...kinds.entries()]
    .sort((a, b) => cmp(a[0], b[0]))
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");
}

function headerSection(input: CommentInput): string {
  const { review } = input;
  const range = `${shortRef(review.base)}...${shortRef(review.head)}`;
  const files = plural(review.files.length, "file");
  const lines = [MARKER, "## CodePlumb: what this pull request changes", ""];
  if (review.impact === null) {
    lines.push(
      `**No impact data**: this repository has no index, so only the ${files} in ${code(range)} are counted.`,
    );
  } else {
    const { risk } = review.impact;
    const kinds = kindsText(review.impact);
    lines.push(
      `**Risk: ${risk.level} (${risk.score}/100)** · ${files} · ${plural(review.impact.changed.length, "symbol change")}${kinds ? ` (${kinds})` : ""} · ${code(range)}`,
    );
    for (const r of risk.reasons.slice(0, CAPS.riskReasons)) lines.push(`- ${code(r)}`);
    if (risk.reasons.length > CAPS.riskReasons)
      lines.push(`- and ${risk.reasons.length - CAPS.riskReasons} more`);
  }
  if (input.recipe.state === "none") {
    lines.push(
      "",
      "> **Structural radius only.** This repository has no committed `.codeplumb/recipe.json`, so the radius follows imports, calls and renders, and routes, endpoints and tables are not linked. A recipe lets this comment show what developers see locally.",
    );
  } else if (input.recipe.approved === 0) {
    lines.push(
      "",
      "> **Structural radius only.** No rule of `.codeplumb/recipe.json` is approved, so the radius follows imports, calls and renders, and routes, endpoints and tables are not linked. Approving the rules (`codeplumb recipe adopt`) lets this comment show what developers see locally.",
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Added and changed ids of the review, by kind, to mark duplicate members that belong to this pull request. */
function changeKinds(review: ReviewJson): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of review.changes) if (c.kind !== "removed") out.set(c.id, c.kind);
  return out;
}

function duplicatesSection(input: CommentInput): string {
  const lines = ["### Duplicates", ""];
  if (input.duplicates === null) {
    lines.push(`The duplicate check did not run: ${code(input.duplicatesError ?? "unknown error")}`);
    return `${lines.join("\n")}\n`;
  }
  const { summary, clusters } = input.duplicates;
  if (clusters.length === 0) {
    lines.push("No duplicates in the code this pull request adds or changes.");
    return `${lines.join("\n")}\n`;
  }
  const mine = changeKinds(input.review);
  lines.push(
    `${plural(summary.clusters, "group")} with code this pull request adds or changes · ${plural(summary.functions, "function")} · ${plural(summary.duplicateLines, "duplicate line")}`,
    "",
  );
  clusters.slice(0, CAPS.clusters).forEach((c: DupCluster, i: number) => {
    const keep = c.members.find((m) => m.keep);
    lines.push(
      `${i + 1}. **${c.tier}**, ${plural(c.size, "function")}, ${plural(c.loc, "line")}${keep ? `: keep ${code(`${locate(keep.path, keep.line)} ${keep.name}`)}${flag(mine.get(keep.id))}` : ""}`,
    );
    const others = c.members.filter((m) => !m.keep);
    for (const m of others.slice(0, CAPS.membersPerCluster)) {
      const sim = `${m.tier ?? "near"}${m.score === null ? "" : ` ${m.score.toFixed(2)}`}`;
      lines.push(`   - ${code(`${locate(m.path, m.line)} ${m.name}`)} (${sim})${flag(mine.get(m.id))}`);
    }
    if (others.length > CAPS.membersPerCluster)
      lines.push(`   - and ${others.length - CAPS.membersPerCluster} more`);
  });
  if (clusters.length > CAPS.clusters)
    lines.push(`${clusters.length - CAPS.clusters} more group(s) are in \`codeplumb duplicates --since\`.`);
  return `${lines.join("\n")}\n`;
}

const flag = (kind: string | undefined): string =>
  kind === undefined ? "" : kind === "added" ? " **added here**" : " **changed here**";

function changedSection(review: ReviewJson): string {
  const impact = review.impact;
  if (impact === null || impact.changed.length === 0) {
    return `### Changed symbols\n\nNo indexed symbols changed in this range.\n`;
  }
  const byId = new Map<string, ChangeConsumers>(impact.consumers.map((c) => [c.id, c]));
  const lines = [
    `### Changed symbols (${impact.changed.length})`,
    "",
    "| Change | Symbol | Where | Direct | Potential |",
    "| --- | --- | --- | ---: | ---: |",
  ];
  for (const c of impact.changed.slice(0, CAPS.changedRows)) {
    const side = c.after ?? c.before;
    const cons = byId.get(c.id);
    const sig = c.signatureChanged ? " (signature)" : "";
    lines.push(
      `| ${c.kind}${sig} | ${cell(nameOfId(c.id))} | ${side ? cell(locate(side.path, side.line)) : ""} | ${cons?.directTotal ?? 0} | ${cons?.potentialTotal ?? 0} |`,
    );
  }
  if (impact.changed.length > CAPS.changedRows)
    lines.push("", `and ${impact.changed.length - CAPS.changedRows} more in \`codeplumb review --json\`.`);
  return `${lines.join("\n")}\n`;
}

function crossingsSection(review: ReviewJson): string {
  const crossings = review.impact?.crossings ?? [];
  if (crossings.length === 0) return "";
  const lines = [`### Crossings (${crossings.length})`, ""];
  for (const x of crossings.slice(0, CAPS.crossings))
    lines.push(`- ${x.kind}: ${code(nameOfId(x.from))} is used from ${code(nameOfId(x.to))}`);
  if (crossings.length > CAPS.crossings) lines.push(`- and ${crossings.length - CAPS.crossings} more`);
  return `${lines.join("\n")}\n`;
}

/**
 * The line under the overlap section (issue #431). It is the only text about CodePlumb Team in the comment: changing it
 * changes docs/SPEC.md section 10 too.
 */
export const TEAM_HINT =
  "<sub>File-level overlap between open pull requests. CodePlumb Team also warns before a pull request opens, finds code that depends on what another change touches, and gives a landing order: [codeplumb.dev/team/](https://codeplumb.dev/team/?utm_source=github&utm_medium=product&utm_campaign=pr-comment)</sub>\n";

/** The line under the overlap section when the comment also has a collisions section. */
export const OVERLAP_BESIDE =
  "<sub>File-level overlap. Collisions in indexed code are in their own section.</sub>";

/**
 * Other open pull requests on the same files: numbers and paths only, no titles and no names of people. `beside` is
 * true when the comment also has a collisions section, which may list the same pull requests.
 */
function overlapSection(overlap: Overlap[], beside: boolean): string {
  if (overlap.length === 0) return "";
  const lines = [`### Overlap with open pull requests (${overlap.length})`, ""];
  for (const o of overlap.slice(0, CAPS.overlaps)) {
    const shown = o.paths.slice(0, CAPS.overlapPaths).map((p) => code(p));
    const more = o.paths.length - shown.length;
    const last = shown.length > 1 && more === 0 ? ` and ${shown.pop()}` : "";
    const tail =
      more > 0
        ? ` and ${plural(more, "more file")} that this pull request also changes`
        : ", which this pull request also changes";
    lines.push(`- #${o.number} changes ${shown.join(", ")}${last}${tail}`);
  }
  if (overlap.length > CAPS.overlaps) lines.push(`- and ${overlap.length - CAPS.overlaps} more`);
  if (beside) lines.push("", OVERLAP_BESIDE);
  return `${lines.join("\n")}\n`;
}

/** One place of a team crossing: the functions, or the file paths of an import (an import has no source line). */
function teamItem(f: CrossingFinding): string {
  return f.srcLine === 0
    ? `${code(f.srcPath, CELL_MAX)} uses ${code(f.dstPath, CELL_MAX)}`
    : `${code(f.srcName, CELL_MAX)} uses ${code(f.dstName, CELL_MAX)}`;
}

/**
 * Edges that break a team group's `mayUse`, by pair of groups (a separate section from `Crossings`). Group and
 * function names come from the team and the repository: they are code spans like every other name here.
 */
function teamBoundariesSection(input: CommentInput): string {
  const found = input.teamBoundaries?.crossings ?? [];
  const status = input.boundaryCheck;
  if (found.length === 0 && status === undefined) return "";
  const pairs = new Map<string, { src: string; dst: string; items: CrossingFinding[] }>();
  for (const f of found) {
    const key = `${f.srcGroup}\0${f.dstGroup}`;
    const pair = pairs.get(key) ?? { src: f.srcGroup, dst: f.dstGroup, items: [] };
    pair.items.push(f);
    pairs.set(key, pair);
  }
  const sorted = [...pairs.values()].sort((a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst));
  const lines = [`### Team boundaries (${sorted.length})`, ""];
  if (status === "passed") lines.push("Boundary check: passed", "");
  if (status === "failed") lines.push(`Boundary check: failed (${plural(found.length, "crossing")})`, "");
  for (const p of sorted.slice(0, CAPS.teamPairs)) {
    const shown = p.items.slice(0, CAPS.teamItemsPerPair).map(teamItem).join(", ");
    lines.push(
      `- ${code(p.src, CELL_MAX)} → ${code(p.dst, CELL_MAX)}: ${shown} (${plural(p.items.length, "edge")} in total)`,
    );
  }
  if (sorted.length > CAPS.teamPairs) lines.push(`- and ${sorted.length - CAPS.teamPairs} more`);
  return `${lines.join("\n").trimEnd()}\n`;
}

const TIER_ORDER = { direct: 0, potential: 1, reachable: 2 } as const;

/** One collision seen from this pull request. */
interface Pair {
  row: CollisionFinding;
  /** The other change; undefined when its id cannot be parsed. */
  other: ParsedChangeSetId | undefined;
  /** Which of the two should land first; undefined without advice. */
  first?: "other" | "this";
}

/** The collisions as pairs, `direct` first, then `potential`, then `reachable`, each in the CLI's order. */
function pairsOf(list: CollisionFinding[], pr: number): Pair[] {
  const isSelf = (id: string): boolean => {
    const p = parseChangeSetId(id);
    return p?.source === "pr" && p.pr === pr;
  };
  return [...list]
    .sort((x, y) => TIER_ORDER[x.tier] - TIER_ORDER[y.tier])
    .map((row) => {
      const self = isSelf(row.a) ? row.a : isSelf(row.b) ? row.b : undefined;
      if (self === undefined) return { row, other: undefined };
      const id = self === row.a ? row.b : row.a;
      const pair: Pair = { row, other: parseChangeSetId(id) };
      if (row.land_first === id) pair.first = "other";
      else if (row.land_first === self) pair.first = "this";
      return pair;
    });
}

function changeName({ row, other }: Pair, owners: ReadonlyMap<string, string> | undefined): string {
  if (other === undefined) return "another open change";
  if (other.source === "pr") return `**#${other.pr}**`;
  if (other.source === "branch") return `branch ${code(other.name, CELL_MAX)}`;
  const id = parseChangeSetId(row.a)?.source === "session" ? row.a : row.b;
  const owner = (owners?.get(id) ?? "").trim();
  return owner === "" ? "an agent session" : `agent session of ${code(owner, CELL_MAX)}`;
}

/** A node id without its kind and repository: the path of a `file:` id. */
const afterRepo = (id: string): string => id.slice(id.indexOf(":", id.indexOf(":") + 1) + 1);

/** The shared code: symbol names when there are any, else the paths, at most 3, then how many more. */
export function sharedCode(row: Pick<CollisionFinding, "nodes" | "nodes_total">): {
  files: boolean;
  text: string;
} {
  const symbols = row.nodes.filter((id) => id.startsWith("sym:"));
  const ids = symbols.length > 0 ? symbols : row.nodes;
  const files = ids.length > 0 && ids.every((id) => id.startsWith("file:"));
  if (ids.length === 0) return { files, text: "" };
  const shown = ids
    .slice(0, CAPS.collisionNames)
    .map((id) => (symbols.length > 0 ? code(nameOfId(id), CELL_MAX) : code(afterRepo(id))));
  // With nodes left out of the list, the kind of the missing ones is not known, so no number.
  const rest = ids.length - shown.length;
  const more = row.nodes_total !== row.nodes.length ? " and more" : rest > 0 ? ` and ${rest} more` : "";
  return { files, text: `${shown.join(", ")}${more}` };
}

function collisionText({ row }: Pair): string {
  const { files, text } = sharedCode(row);
  const what = text === "" ? "" : `: ${text}`;
  if (row.tier === "reachable") return `is linked to this pull request at a distance${what}.`;
  if (row.tier === "direct") {
    const noun = !files ? "code" : row.nodes_total === 1 ? "file" : "files";
    return `changes the same ${noun}${what}.`;
  }
  // The shared nodes of a potential row are changed by one side only, and the row does not say which.
  return `is linked to this pull request${text === "" ? "" : ` through ${text}`}.`;
}

/** Why one change lands first, in words, for the change `first`; empty for an unknown reason. */
export function landingReason(reason: string | undefined, first: "other" | "this"): string {
  if (reason === "smaller_radius") return "less code depends on it";
  if (reason === "older") return "it is older";
  if (reason !== "upstream") return "";
  return first === "other" ? "this pull request depends on it" : "the other change depends on it";
}

/** `Land ... first (<reason>).`, or empty without advice. */
function landingAdvice({ row, other, first }: Pair): string {
  if (first === undefined) return "";
  let target = "this one";
  if (first === "other") {
    if (other === undefined) target = "that change";
    else if (other.source === "pr") target = `#${other.pr}`;
    else if (other.source === "branch") target = code(other.name, CELL_MAX);
    else target = "that session's change";
  }
  const reason = landingReason(row.land_first_reason, first);
  return `Land ${target} first${reason === "" ? "" : ` (${reason})`}.`;
}

/** The open changes that collide with this pull request: who, the shared code and which should land first. */
function collisionsSection(found: CommentInput["collisions"]): string {
  if (!found || found.list.length === 0) return "";
  const pairs = pairsOf(found.list, found.pr);
  const lines = [`### Collisions with open changes (${pairs.length})`, ""];
  let advised = false;
  for (const pair of pairs.slice(0, CAPS.collisions)) {
    const advice = found.landingOrder === "off" ? "" : landingAdvice(pair);
    if (advice !== "") advised = true;
    const yours = pair.row.own === true ? " (yours)" : "";
    lines.push(
      `- ${changeName(pair, found.owners)}${yours} ${collisionText(pair)}${advice === "" ? "" : ` ${advice}`}`,
    );
  }
  if (pairs.length > CAPS.collisions) lines.push(`- and ${pairs.length - CAPS.collisions} more`);
  if (advised) lines.push("", "<sub>Landing order is advice for each pair.</sub>");
  return `${lines.join("\n")}\n`;
}

/** The pull requests of a named line as code spans: at most `CAPS.crossRepoPrs`, then "and N more". */
function crossRepoRefs(repo: string, prs: number[]): string {
  const shown = prs.slice(0, CAPS.crossRepoPrs).map((n) => code(`${repo}#${n}`));
  const rest = prs.length - shown.length;
  return `${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/**
 * One line of the cross-repo sections. Every name, method and path is a code span; a pull request is the text
 * `owner/name#77`, never a link, because nothing the server sends becomes a link.
 */
function crossRepoLine(f: CrossRepoLine): string {
  const gone = f.role === "calls" && f.removed === true ? " is removed here and" : "";
  const what = `${code(`${f.method === "*" ? "ANY" : f.method} ${f.path}`)}${gone}`;
  if (f.repo === undefined) {
    const n = f.repos ?? 0;
    const others = `${n} other ${n === 1 ? "repository" : "repositories"}`;
    if (f.role === "calls") return `${what} ${f.possible ? "may be called" : "is called"} from ${others}.`;
    return `${what} ${f.possible ? "may be changed" : "is changed"} in ${others}.`;
  }
  const repo = code(f.repo);
  const prs = f.prs ?? [];
  const refs = crossRepoRefs(f.repo, prs);
  const several = prs.length > 1;
  if (f.role === "calls") {
    const verb = f.possible ? "may be called by" : "is called by";
    if (f.main !== true) return `${what} ${verb} ${refs}.`;
    return `${what} ${verb} ${repo}.${prs.length > 0 ? ` ${refs} also ${several ? "change" : "changes"} that call.` : ""}`;
  }
  if (f.main !== true) return `${what} ${f.possible ? "may be changed by" : "is changed by"} ${refs}.`;
  return `${what} ${f.possible ? "may be served by" : "is served by"} ${repo}. ${refs} ${several ? "change" : "changes"} it.`;
}

/** What the note says for each reason a child skipped the removed-route check. */
const CROSS_REPO_SKIPPED_TEXT = {
  large: "the repository is too large",
  slow: "the check took too long",
  many: "this pull request changes too many files",
  unread: "the base could not be compared",
} as const;

/**
 * Callers in other repositories (what this pull request serves, called elsewhere) and endpoints changed in other
 * repositories (what it calls, served and changed elsewhere), each at most `CAPS.crossRepo` lines and then "and N
 * more"; `(n)` is the full count. No line means no section and no "all clear".
 */
function crossRepoSection(
  found: CommentInput["crossRepo"],
  skipped?: CommentInput["crossRepoSkipped"],
  unchecked?: boolean,
): string {
  // No answer at all: the note names no repository, so a public repository's comment has it too.
  if (skipped === "unfinished")
    return "### Callers in other repositories\n\n<sub>The cross-repo lookup did not finish on this run.</sub>\n";
  const note =
    skipped === "large" || skipped === "slow" || skipped === "many" || skipped === "unread"
      ? `<sub>Removed routes were not checked on this run: ${CROSS_REPO_SKIPPED_TEXT[skipped]}.</sub>\n`
      : "";
  if (!found || found.length === 0)
    return unchecked === true && note !== "" ? `### Callers in other repositories\n\n${note}` : "";
  const parts: string[] = [];
  for (const [role, title] of [
    ["calls", "Callers in other repositories"],
    ["serves", "Endpoints changed in other repositories"],
  ] as const) {
    // A removed endpoint comes first (the sort is stable, so key order holds inside each group).
    const mine = found
      .filter((f) => f.role === role)
      .sort((a, b) => Number(b.removed === true) - Number(a.removed === true));
    if (mine.length === 0) continue;
    const lines = [`### ${title} (${mine.length})`, ""];
    for (const f of mine.slice(0, CAPS.crossRepo)) lines.push(`- ${crossRepoLine(f)}`);
    if (mine.length > CAPS.crossRepo) lines.push(`- and ${mine.length - CAPS.crossRepo} more`);
    parts.push(`${lines.join("\n")}\n`);
  }
  if (note !== "") parts.push(note);
  return parts.join("\n");
}

/**
 * The warning annotation when a change that is not the person's own should land first, else null. It is a workflow
 * command, so it holds numbers only: nothing else from the server.
 */
export function landingWarning(list: CollisionFinding[], pr: number): string | null {
  const before = pairsOf(list, pr).filter((p) => p.first === "other" && p.row.own !== true);
  if (before.length === 0) return null;
  const prs = before
    .flatMap((p) => (p.other?.source === "pr" ? [`#${p.other.pr}`] : []))
    .slice(0, CAPS.landingPrs);
  const rest = before.length - prs.length;
  const changes = rest === 1 ? "change" : "changes";
  let after: string;
  if (prs.length === 0) after = `${rest} other open ${changes}`;
  else if (rest > 0) after = `${prs.join(", ")} and ${rest} more open ${changes}`;
  else after = prs.length === 1 ? `${prs[0]}` : `${prs.slice(0, -1).join(", ")} and ${prs.at(-1)}`;
  return `::warning title=CodePlumb landing order::This pull request should land after ${after}. The CodePlumb comment has the reasons.`;
}

const ZERO_WIDTH_SPACE = "\u200b";

/**
 * A zero-width space inside each mention, issue or pull request reference (`#12`, `owner/repo#12`), `GH-12` reference
 * and bare URL (no `scheme://` and no `www.` stays whole), so GitHub does not turn them into links on the rendered
 * text. A code span needs none of this: GitHub resolves nothing inside one.
 */
const breakReferences = (text: string): string =>
  text
    .replaceAll("@", `@${ZERO_WIDTH_SPACE}`)
    .replaceAll("#", `#${ZERO_WIDTH_SPACE}`)
    .replace(/\bgh-(?=\d)/gi, (m) => `${m}${ZERO_WIDTH_SPACE}`)
    .replace(/\b([a-z][a-z0-9+.-]{0,31}):\/\//gi, `$1:${ZERO_WIDTH_SPACE}//`)
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}${ZERO_WIDTH_SPACE}.`);

/**
 * Untrusted text as plain Markdown text: cleaned, cut, and every Markdown character escaped. One line; never a heading,
 * a table cell or an HTML tag. In the comment it also needs `breakReferences`.
 */
function plainText(text: string, max: number): string {
  const t = sanitize(text, max).replace(/[\\`*_[\]<>&#|~!]/g, "\\$&");
  return t === "" ? "-" : t;
}

/**
 * Untrusted text as code inside an HTML line such as `<summary>`, where Markdown is not read: a backtick there is a
 * plain character and protects nothing, so this is a `<code>` element with the HTML characters escaped.
 */
function htmlCode(text: string, max: number): string {
  const t = sanitize(text, max).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<code>${t === "" ? "-" : t}</code>`;
}

/**
 * The job summary of a failed boundary check: one line per crossing (`<from group> → <to group>: <symbol> (<path>)`,
 * an import has no symbol and reads `<path> (import)`), at most `CAPS.summaryCrossings`, then `and <n> more`. Group
 * and symbol names come from the team and the repository, so they are escaped text. Ends with a newline.
 */
export function buildBoundarySummary(crossings: CrossingFinding[]): string {
  const lines = ["## Boundary check failed", ""];
  for (const f of crossings.slice(0, CAPS.summaryCrossings)) {
    const where =
      f.srcLine === 0 && f.srcName === f.srcPath
        ? `${plainText(f.srcPath, LINE_MAX)} (import)`
        : `${plainText(f.srcName, LINE_MAX)} (${plainText(f.srcPath, LINE_MAX)})`;
    lines.push(`- ${plainText(f.srcGroup, CELL_MAX)} → ${plainText(f.dstGroup, CELL_MAX)}: ${where}`);
  }
  if (crossings.length > CAPS.summaryCrossings)
    lines.push(`- and ${crossings.length - CAPS.summaryCrossings} more`);
  return `${lines.join("\n")}\n`;
}

function consumersSection(review: ReviewJson): string {
  const used = (review.impact?.consumers ?? []).filter(
    (c) => c.directTotal + c.potentialTotal + c.reachableTotal > 0,
  );
  if (used.length === 0) return "";
  const lines = ["### Consumers", ""];
  const impact = review.impact;
  if (impact && impact.reachable.total > 0) lines.push(`Reachable (4+ hops): ${impact.reachable.total}`, "");
  if (impact && impact.hubs.length > 0) {
    const shown = impact.hubs
      .slice(0, CAPS.hubs)
      .map((h) => `${code(nameOfId(h.hub), CELL_MAX)} (${h.consumersTotal})`);
    const more = impact.hubs.length - CAPS.hubs;
    lines.push(`Hubs: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`, "");
  }
  for (const c of used.slice(0, CAPS.consumerChanges)) {
    lines.push(
      "<details>",
      `<summary>${htmlCode(nameOfId(c.id), CELL_MAX)}: ${c.directTotal} direct, ${c.potentialTotal} potential</summary>`,
      "",
    );
    if (c.directTotal > 0) {
      lines.push(`Directly affected (${c.directTotal}):`, "");
      for (const d of c.direct.slice(0, CAPS.directPerChange)) lines.push(`- ${code(consumerLine(d))}`);
      if (c.directTotal > CAPS.directPerChange)
        lines.push(`- and ${c.directTotal - CAPS.directPerChange} more`);
      lines.push("");
    }
    if (c.potentialTotal > 0) {
      lines.push(`Potentially affected (${c.potentialTotal}):`, "");
      for (const p of c.potential.slice(0, CAPS.potentialPerChange)) lines.push(`- ${code(consumerLine(p))}`);
      if (c.potentialTotal > CAPS.potentialPerChange)
        lines.push(`- and ${c.potentialTotal - CAPS.potentialPerChange} more`);
      lines.push("");
    }
    lines.push("</details>", "");
  }
  if (used.length > CAPS.consumerChanges)
    lines.push(
      `Consumers of ${used.length - CAPS.consumerChanges} more change(s) are in \`codeplumb review --json\`.`,
    );
  return `${lines.join("\n").trimEnd()}\n`;
}

/** Longest the possible-causes section is, in characters; candidates 5, 4 and 3 are dropped (in that order) to fit. */
export const ORIGIN_MAX = 1200;
const ORIGIN_TITLE_MAX = 80;
/** The candidates listed: the likely ones (at most 2), then the first three possible ones. */
const ORIGIN_POSSIBLE_LISTED = 3;
const EVIDENCE_TEXT: Record<FixEvidence, string> = {
  title: "title",
  label: "bug label",
  closes_bug: "closes a bug issue",
};
/**
 * Why a candidate is listed: how much of the blamed lines it last wrote, and how it touched the fixed code. A fix that
 * only adds code has no fixed lines (`adjacent` mode), so the lines blamed are the ones around it.
 */
function originReason(c: Candidate, mode: BugOriginReport["blame"]["mode"]): string {
  const parts: string[] = [];
  if (c.blame !== null && c.blame.lines > 0)
    parts.push(
      `last wrote ${Math.max(1, Math.round(c.blame.share * 100))}% of the ${mode === "adjacent" ? "lines around the fix" : "fixed lines"}`,
    );
  const name = c.via[0]?.name;
  const hop = c.hop ?? 2;
  switch (c.match) {
    case "changed":
      parts.push("edited the fixed function");
      break;
    case "direct":
      parts.push(
        `edited ${name === undefined ? "code the fix calls" : `code ${code(name, CELL_MAX)} calls`}`,
      );
      break;
    case "potential":
      parts.push(
        `edited ${name === undefined ? "code the fix depends on" : `code ${code(name, CELL_MAX)} depends on`} (${plural(hop, "step")} away)`,
      );
      break;
    case "file":
      parts.push("edited a file the fix changed");
      break;
    case null:
      break;
  }
  return parts.length > 0 ? parts.join("; ") : "touched the fixed code";
}

function originLine(c: Candidate, n: number, mode: BugOriginReport["blame"]["mode"]): string {
  const ref = c.pr === null ? `commit ${c.sha.slice(0, 7)}` : `#${c.pr}`;
  return `${n}. ${ref} ${breakReferences(plainText(c.untrusted_title, ORIGIN_TITLE_MAX))} (merged ${c.merged_at.slice(0, 10)}): ${originReason(c, mode)}`;
}

/**
 * The collapsed section "Possible causes of this bug": the likely causes, then the first three possible ones, each
 * with its evidence, and a line that says they are leads and not verdicts. The report has no author field; a title comes
 * from history, where `commitTitle` (core `origin/prmap.ts`) leaves out the names of the merge forms it knows, and any
 * other title is shown as written, so it can hold a name. Empty for a pull request that is not a fix, and when there is neither a report nor the note
 * of a shallow checkout. At most `ORIGIN_MAX` characters.
 */
function originSection(origin: CommentInput["origin"]): string {
  if (!origin) return "";
  const wrap = (body: string[]): string =>
    `${["<details>", "<summary>Possible causes of this bug</summary>", "", ...body, "", "</details>"].join("\n")}\n`;
  const { report } = origin;
  if (report === null) {
    if (!origin.note) return "";
    return wrap([
      "Possible causes could not be computed: this checkout is shallow. Set fetch-depth: 0 on the checkout step.",
    ]);
  }
  const listed = [...report.likely, ...report.possible.slice(0, ORIGIN_POSSIBLE_LISTED)];
  let intro: string;
  if (report.no_likely_reason === "no_candidates") {
    intro = "No earlier change touched the fixed code.";
  } else if (report.no_likely_reason === "weak_evidence") {
    intro = "No likely cause found. These earlier changes touched the fixed code, but the evidence is weak.";
  } else if (listed.length === 0) {
    return "";
  } else {
    const why = origin.evidence.map((e) => EVIDENCE_TEXT[e]).join(", ");
    intro = `This looks like a fix (${why}). These earlier changes may have introduced the bug. They are leads to check, not verdicts.`;
  }
  // The CLI's own words when it skipped history lookups: an absence is not stated as fact after a cut-off.
  const skipped = report.limits.history_skipped;
  const incomplete =
    skipped > 0
      ? [
          "",
          `Note: ${plural(skipped, "history lookup was", "history lookups were")} skipped (time limit or a git error); the list may be incomplete.`,
        ]
      : [];
  for (let shown = listed.length; ; shown--) {
    const lines = listed.slice(0, shown).map((c, i) => originLine(c, i + 1, report.blame.mode));
    const text = wrap([intro, ...(lines.length === 0 ? [] : ["", ...lines]), ...incomplete]);
    if (text.length <= ORIGIN_MAX || shown <= 2) return text;
  }
}

/** `### Recipe`: only when a rule is not approved, a rule changed or a site is uncovered. Ids, paths and counts only. */
function recipeSection(input: CommentInput): string {
  const r = input.recipe;
  if (r.state === "none" || (r.state === "approved" && r.changed.length === 0)) return "";
  const lines = ["### Recipe", ""];
  const verify =
    r.verifies === null
      ? "the lock could not be checked"
      : r.verifies
        ? "the head lock verifies"
        : "the head lock does not verify";
  lines.push(
    `${r.state} · ${r.approved} approved · ${r.stale} stale · ${r.unapproved} unapproved · ${verify}`,
  );
  if (r.changed.length > 0) {
    lines.push("", `Rules changed (${r.changed.length}):`, "");
    for (const c of r.changed.slice(0, CAPS.recipeList))
      lines.push(`- ${code(c.rule_id, CELL_MAX)}: ${code(c.from, 12)} to ${code(c.to, 12)}`);
    if (r.changed.length > CAPS.recipeList) lines.push(`- and ${r.changed.length - CAPS.recipeList} more`);
  }
  if (r.uncovered.length > 0) {
    lines.push("", `Sites no rule covers (${r.uncovered.length}):`, "");
    for (const u of r.uncovered.slice(0, CAPS.recipeList))
      lines.push(`- ${code(`${u.path}:${u.line}`)}${u.probe === "" ? "" : ` (${code(u.probe, 40)})`}`);
    if (r.uncovered.length > CAPS.recipeList)
      lines.push(`- and ${r.uncovered.length - CAPS.recipeList} more`);
  }
  return `${lines.join("\n")}\n`;
}

const isDuplicateNote = (n: string): boolean => /^New function .* duplicates /.test(n);

function notesSection(input: CommentInput): string {
  const all = (input.review.impact?.notes ?? []).filter(
    // The Duplicates section says the same with more detail, when the duplicate check ran.
    (n) => input.duplicates === null || !isDuplicateNote(n),
  );
  if (all.length === 0) return "";
  const lines = ["### Notes", ""];
  for (const n of all.slice(0, CAPS.notes)) lines.push(`- ${code(n, 300)}`);
  if (all.length > CAPS.notes) lines.push(`- and ${all.length - CAPS.notes} more`);
  return `${lines.join("\n")}\n`;
}

function footerSection(input: CommentInput): string {
  const tiers = input.embed ? "exact, near and code-vector" : "exact and near";
  const v = input.version ? `CodePlumb ${sanitize(input.version, 20)} · ` : "CodePlumb · ";
  return `<sub>${v}duplicate tiers: ${tiers} · deterministic checks · updated for ${breakReferences(plainText(shortRef(sanitize(input.review.head, 60)), 60))}</sub>\n`;
}

/**
 * The comment when the analysis could not run (issue #282, fail open): the same marker as the full comment, so the
 * earlier comment is updated in place, and one bounded line saying why. `reason` is untrusted text. The same text is
 * built by `action/post-failure.sh` when the install failed and this script is not there; a test keeps them equal.
 */
export function buildFailureComment(reason: string): string {
  return [
    MARKER,
    "## CodePlumb: the analysis failed",
    "",
    `CodePlumb could not analyze this pull request: ${code(reason, FAILURE_MAX)}`,
    "",
    "<sub>The pull request itself is not affected. The job log of the CodePlumb step has the details.</sub>",
    "",
  ].join("\n");
}
/** Longest reason in the failure comment, in characters. */
export const FAILURE_MAX = 200;

const OMITTED = "\n_Part of this comment was left out to stay under GitHub's comment size limit._\n";

/**
 * The comment body: a hidden marker, then risk, the gate section (when the gate step ran), duplicates, changed symbols, crossings, overlap with open pull requests, team boundaries, the collisions section, the cross-repo sections, consumers, the possible causes of a fix, notes and a footer.
 * Never longer than `MAX_BODY` characters: when the sections together are too long, the least important are dropped
 * first (the possible causes of a fix, the team line, consumers, notes, the cross-repo sections, the overlap section, the collisions section, team boundaries, crossings, then the changed-symbol table) and a last resort cuts the text.
 */
export function buildComment(input: CommentInput, limit = MAX_BODY): string {
  const collisions = collisionsSection(input.collisions);
  const crossRepo = crossRepoSection(input.crossRepo, input.crossRepoSkipped, input.crossRepoUnchecked);
  const overlap = overlapSection(input.overlap ?? [], collisions !== "");
  const sections = {
    header: headerSection(input),
    gate: gateSection(input),
    duplicates: duplicatesSection(input),
    recipe: recipeSection(input),
    changed: changedSection(input.review),
    crossings: crossingsSection(input.review),
    overlap,
    teamHint: input.teamHint === true && overlap !== "" ? TEAM_HINT : "",
    teamBoundaries: teamBoundariesSection(input),
    collisions,
    crossRepo,
    consumers: consumersSection(input.review),
    origin: originSection(input.origin),
    notes: notesSection(input),
    footer: footerSection(input),
  };
  const order = [
    "header",
    "gate",
    "duplicates",
    "recipe",
    "changed",
    "crossings",
    "overlap",
    "teamHint",
    "teamBoundaries",
    "collisions",
    "crossRepo",
    "consumers",
    "origin",
    "notes",
    "footer",
  ] as const;
  // The team line goes first and adds no "left out" note: it is a line of the overlap section, not a section of its own.
  const dropOrder = [
    "origin",
    "teamHint",
    "consumers",
    "notes",
    "crossRepo",
    "overlap",
    "collisions",
    "teamBoundaries",
    "crossings",
    "changed",
  ] as const;
  const join = (): string =>
    order
      .map((k) => sections[k])
      .filter((s) => s !== "")
      .join("\n");
  let body = join();
  let omitted = false;
  for (const k of dropOrder) {
    if (body.length <= limit) break;
    // An absent possible causes section is nothing to drop, and says nothing about a left-out part.
    if (k === "origin" && sections.origin === "") continue;
    sections[k] = "";
    if (k !== "teamHint") omitted = true;
    body = join();
  }
  if (omitted) body = `${body.trimEnd()}\n${OMITTED}`;
  if (body.length > limit) {
    const keep = limit - OMITTED.length;
    body = `${body.slice(0, keep).replace(/[\ud800-\udbff]$/, "")}${OMITTED}`;
  }
  return body;
}
