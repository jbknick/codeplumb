import { matchAny } from "../overlay/select.js";
import type { Group } from "../overlay/types.js";
import { cleanUntrustedText } from "../text/untrusted.js";
import { ruleAppliesTo, rulesMatching } from "./forbid.js";
import { ruleGroupCounts } from "./load.js";
import { type LintTool, RULES_FILE, type RuleChecks, type Rules } from "./schema.js";

export type RulesForOrigin = "rules" | "overlay" | "team";

export interface RulesForGroup {
  id: string;
  untrusted_name: string;
  source: string;
  confidence: number | null;
  approved: boolean;
  origin: RulesForOrigin;
}

export interface RulesForForbid {
  id: string;
  untrusted_message: string;
  untrusted_use?: string;
}
/** A rule of an installed linter; `codeplumb rules lint` runs it. */
export interface RulesForLint {
  id: string;
  tool: LintTool;
  /** The linter's own rule name. */
  rule: string;
  untrusted_message: string;
}
export interface RulesForJudgment {
  id: string;
  untrusted_text: string;
}

export interface RulesForResult {
  path: string;
  groups: RulesForGroup[];
  may_use: { id: string; untrusted_name: string; public: string[] }[];
  may_not_use: string[];
  public_interfaces_here: string[];
  checks: RuleChecks;
  /** Forbid rules whose `files` match this path: a matching line an edit adds is sent back at turn end. */
  forbid: RulesForForbid[];
  /** Lint rules whose `files` match this path. */
  lint: RulesForLint[];
  /** Judgment rules whose `files` match this path: prose a reviewer reads. */
  judgment: RulesForJudgment[];
  rules_errors: string[];
}

export interface RulesForInput {
  /** The committed rules (`loadRules(root)`), and the errors it returned. */
  rules: Rules;
  rulesErrors?: string[];
  /** The person's overlay groups. */
  overlay?: Group[];
  /** The team's groups. */
  team?: Group[];
  /** Workspace id and file node id of the path, for `workspace` and `ids` selectors. */
  workspace?: string;
  fileId?: string;
}

const NAME_MAX = 60;
/**
 * A loadRules error quotes the repo's rules file (zod key names, JSON.parse snippets), so it is untrusted. Only the
 * file name and a fixed kind survive; nothing the file said is passed on.
 */
function safeRulesError(e: string): string {
  const i = e.indexOf(": ");
  const file = cleanUntrustedText(i < 0 ? RULES_FILE : e.slice(0, i), NAME_MAX);
  const kind = e.slice(i + 2).startsWith("cannot read or parse")
    ? "cannot be read or parsed"
    : "does not match the schema";
  return `${file}: ${kind} (details withheld)`;
}

const name = (s: string): string => cleanUntrustedText(s, NAME_MAX);
/** Longest forbid message and judgment text returned, and the most of each list (the tool response is size capped). */
const MESSAGE_MAX = 200;
const TEXT_MAX = 500;
const LIST_MAX = 10;

interface Entry {
  group: Group;
  origin: RulesForOrigin;
  source: string;
  confidence: number | null;
  approved: boolean;
  public: string[];
  /** Can drive the boundary check. */
  counts: boolean;
}

/**
 * The rules, boundaries and public interfaces that apply to one repo-relative path. Pure: selector matching on that
 * path only (the same `matchAny` the boundary check uses), no store scan. On an id clash the team group wins over
 * the overlay group, and that over the rules group (the order the hooks use).
 */
export function rulesForPath(path: string, input: RulesForInput): RulesForResult {
  const entries = new Map<string, Entry>();
  for (const g of input.team ?? [])
    entries.set(g.id, {
      group: g,
      origin: "team",
      source: "manual",
      confidence: null,
      approved: true,
      public: [],
      counts: true,
    });
  for (const g of input.overlay ?? [])
    if (!entries.has(g.id))
      entries.set(g.id, {
        group: g,
        origin: "overlay",
        source: "manual",
        confidence: null,
        approved: true,
        public: [],
        counts: true,
      });
  for (const g of input.rules.groups)
    if (!entries.has(g.id))
      entries.set(g.id, {
        group: {
          id: g.id,
          name: g.name,
          selectors: g.selectors,
          mayUse: g.mayUse,
          ...(g.mayUseMatch !== undefined ? { mayUseMatch: g.mayUseMatch } : {}),
          ...(g.mayNotUse !== undefined ? { mayNotUse: g.mayNotUse } : {}),
        },
        origin: "rules",
        source: g.source,
        confidence: g.confidence ?? null,
        approved: g.approved,
        public: g.public ?? [],
        counts: ruleGroupCounts(g),
      });

  const node = {
    id: input.fileId ?? `file:${path}`,
    kind: "file",
    path,
    ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
  };
  const mine = [...entries.values()].filter((e) => matchAny(e.group.selectors, node));
  const mineIds = new Set(mine.map((e) => e.group.id));

  // A crossing from a boundary group G into H is allowed when H is in G's `mayUse`; with several boundary groups
  // the target must be allowed by each of them. A group with `mayUseMatch: "any"` only asks for one of its `mayUse`
  // (its own check, not an intersection), so its list adds to the set of groups worth using, and its `mayNotUse`
  // groups are never allowed.
  // A deny-only group (`mayUseMatch: "any"`, `mayUse: null`, a `mayNotUse` list) allows every group but those it denies.
  const boundaries = mine.filter(
    (e) =>
      e.counts &&
      (e.group.mayUse !== null || (e.group.mayUseMatch === "any" && (e.group.mayNotUse?.length ?? 0) > 0)),
  );
  let allowed = null as Set<string> | null;
  const anyUse = new Set<string>();
  const denied = new Set<string>();
  let anyMode = false;
  let denyOnly = false;
  for (const b of boundaries) {
    if (b.group.mayUse === null) {
      denyOnly = true;
      for (const id of b.group.mayNotUse ?? []) denied.add(id);
      continue;
    }
    const list = new Set(b.group.mayUse ?? []);
    if (b.group.mayUseMatch === "any") {
      anyMode = true;
      for (const id of list) anyUse.add(id);
      for (const id of b.group.mayNotUse ?? []) denied.add(id);
    } else allowed = allowed === null ? list : new Set([...allowed].filter((id) => list.has(id)));
  }
  if (anyMode) allowed = allowed === null ? anyUse : new Set([...allowed].filter((id) => anyUse.has(id)));
  if (denyOnly && allowed === null) allowed = new Set(entries.keys());
  if (allowed !== null) for (const id of denied) allowed.delete(id);
  const may_use: RulesForResult["may_use"] = [];
  const may_not_use: string[] = [];
  if (allowed !== null) {
    for (const e of [...entries.values()].sort((a, b) => (a.group.id < b.group.id ? -1 : 1))) {
      const id = e.group.id;
      if (mineIds.has(id) || !e.counts) continue;
      if (allowed.has(id)) may_use.push({ id, untrusted_name: name(e.group.name), public: e.public });
      else may_not_use.push(id);
    }
  }

  const matched = rulesMatching(input.rules, path);
  return {
    path,
    groups: mine.map((e) => ({
      id: e.group.id,
      untrusted_name: name(e.group.name),
      source: e.source,
      confidence: e.confidence,
      approved: e.approved,
      origin: e.origin,
    })),
    may_use,
    may_not_use,
    public_interfaces_here: [...new Set(mine.flatMap((e) => e.public))],
    checks: input.rules.checks,
    forbid: matched.forbid.slice(0, LIST_MAX).map((r) => ({
      id: r.id,
      untrusted_message: cleanUntrustedText(r.message, MESSAGE_MAX),
      ...(r.use === undefined ? {} : { untrusted_use: cleanUntrustedText(r.use, MESSAGE_MAX) }),
    })),
    lint: (input.rules.lint ?? [])
      .filter((r) => ruleAppliesTo(r, path))
      .slice(0, LIST_MAX)
      .map((r) => ({
        id: r.id,
        tool: r.tool,
        rule: r.rule,
        untrusted_message: cleanUntrustedText(r.message, MESSAGE_MAX),
      })),
    judgment: matched.judgment
      .slice(0, LIST_MAX)
      .map((r) => ({ id: r.id, untrusted_text: cleanUntrustedText(r.text, TEXT_MAX) })),
    rules_errors: (input.rulesErrors ?? []).map(safeRulesError),
  };
}
