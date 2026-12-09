import {
  buildGroups,
  type DraftGroup,
  detectFiles,
  escapeKeepStars,
  isObject,
  MAX_GLOB,
  MAX_KEYS,
  MAX_PAIRS,
  readConfigTree,
  show,
} from "./shared.js";
import type { ImportResult, RuleImporter } from "./types.js";

// `sonar-architecture.json` is the intended architecture of SonarQube's architecture analysis. Its keys are documented
// at https://docs.sonarsource.com/sonarqube-cloud/architecture-analysis/code-signatures ("Intended architecture code
// signatures"): `perspectives[]` (`label`, `language`, `qualifiers`: `namespace` for Java and C#, `file` otherwise,
// `groups[]`, `constraints[]`), each group with `label`, `patterns[]` and child `groups[]`, and `constraints[]` of
// `{from, to}` label paths that ALLOW a dependency between siblings (any relationship not listed is forbidden).

const FILES = ["sonar-architecture.json"];
const YAML_FILES = ["sonar-architecture.yml", "sonar-architecture.yaml"];
const MAX_DEPTH = 6;
const MAX_UNKNOWN = 10;
const PERSPECTIVE_KEYS = new Set(["label", "language", "qualifiers", "groups", "constraints"]);
const GROUP_KEYS = new Set(["label", "patterns", "groups", "constraints"]);

/**
 * A Sonar code signature as globs. `a.b.**` is everything inside `a.b`, `a.b.*` its direct children, `a.b*` a prefix
 * and `a.b` exactly that name. A wildcard can only end the signature. `namespace` signatures may start with a
 * `module:` prefix; `file` signatures are `/` paths.
 */
export function signatureGlobs(pattern: string, namespace: boolean): string[] | null {
  let p = pattern.trim();
  if (p === "" || p.length > MAX_GLOB / 2) return null;
  const colon = p.indexOf(":");
  if (namespace && colon >= 0 && !p.slice(0, colon).includes(".")) p = p.slice(colon + 1);
  let end = p.length;
  while (end > 0 && p.charAt(end - 1) === "*") end--;
  const stars = p.slice(end);
  let base = p.slice(0, end);
  if (stars.length > 2 || base.includes("*")) return null;
  const dotted = base.endsWith(namespace ? "." : "/");
  if (dotted) base = base.slice(0, -1);
  const segs = (namespace ? base.split(".") : base.split("/")).filter((s) => s !== "");
  if (segs.length === 0) return stars === "" ? null : ["**"];
  const body = segs.map(escapeKeepStars).join("/");
  const lead = namespace ? "**/" : "";
  if (stars === "") {
    // Exactly this name: a type (`Order.java`) or a package (its direct files).
    return namespace ? [`${lead}${body}.*`, `${lead}${body}/*`] : [`${body}`, `${body}/**`];
  }
  if (!dotted) return [`${lead}${body}${stars.length > 1 ? "**" : "*"}`];
  return [`${lead}${body}/${stars.length > 1 ? "**" : "*"}`];
}

interface Node {
  /** Label path from the perspective root, joined with `/`. */
  path: string;
  label: string;
  patterns: string[];
  children: Node[];
  constraints: { from: string; to: string }[];
  parent: Node | null;
}

function importFile(file: string, root: string): ImportResult {
  const warnings: string[] = [];
  if (!file.endsWith(".json")) {
    return { groups: [], warnings: [`${file}: YAML is not read, convert it to sonar-architecture.json`] };
  }
  const { tree, unreadable } = readConfigTree(root, file);
  if (unreadable || !isObject(tree)) return { groups: [], warnings: [`${file}: needs manual import`] };
  const unknown: string[] = [];
  const flagUnknown = (where: string, obj: Record<string, unknown>, known: ReadonlySet<string>): void => {
    for (const k of Object.keys(obj)) {
      if (!known.has(k) && unknown.length < MAX_UNKNOWN) unknown.push(`${where} ${show(k)}`);
    }
  };
  for (const k of Object.keys(tree)) {
    if (k !== "perspectives" && unknown.length < MAX_UNKNOWN) unknown.push(show(k));
  }
  const perspectives = Array.isArray(tree.perspectives) ? tree.perspectives.filter(isObject) : [];
  if (perspectives.length === 0) {
    return { groups: [], warnings: [`${file}: no perspectives found, needs manual import`] };
  }

  const drafts: DraftGroup[] = [];
  const keys = new Set<string>();
  for (const [pi, persp] of perspectives.entries()) {
    flagUnknown("perspective", persp, PERSPECTIVE_KEYS);
    const lang = typeof persp.language === "string" ? persp.language : `p${pi + 1}`;
    const prefix = perspectives.length > 1 ? `${lang}/` : "";
    const namespace =
      persp.qualifiers === "namespace" ||
      (persp.qualifiers !== "file" && (lang === "java" || lang === "cs" || lang === "csharp"));
    const nodes = new Map<string, Node>();
    const build = (list: unknown, parent: Node | null, depth: number): Node[] => {
      if (!Array.isArray(list) || depth > MAX_DEPTH) return [];
      const out: Node[] = [];
      for (const g of list) {
        if (!isObject(g) || typeof g.label !== "string" || nodes.size >= MAX_KEYS) continue;
        flagUnknown("group", g, GROUP_KEYS);
        const p = parent === null ? g.label : `${parent.path}/${g.label}`;
        if (nodes.has(p)) continue;
        const node: Node = {
          path: p,
          label: g.label,
          patterns: Array.isArray(g.patterns)
            ? g.patterns.filter((x): x is string => typeof x === "string")
            : [],
          children: [],
          constraints: [],
          parent,
        };
        nodes.set(p, node);
        node.children = build(g.groups, node, depth + 1);
        node.constraints = constraintsOf(g.constraints);
        out.push(node);
      }
      return out;
    };
    const constraintsOf = (raw: unknown): { from: string; to: string }[] => {
      if (!Array.isArray(raw)) return [];
      const out: { from: string; to: string }[] = [];
      for (const c of raw.slice(0, MAX_PAIRS)) {
        if (isObject(c) && typeof c.from === "string" && typeof c.to === "string") {
          out.push({ from: c.from, to: c.to });
        }
      }
      return out;
    };
    build(persp.groups, null, 0);
    // Constraints sit on the perspective (label paths from the root) or on a group (paths below that group).
    const all: { from: string; to: string }[] = constraintsOf(persp.constraints);
    for (const n of nodes.values()) {
      for (const c of n.constraints) all.push({ from: `${n.path}/${c.from}`, to: `${n.path}/${c.to}` });
    }
    const allowed = new Map<string, Set<string>>();
    for (const c of all) {
      const from = nodes.get(c.from);
      const to = nodes.get(c.to);
      if (from === undefined || to === undefined) {
        warnings.push(
          `${file}: constraint ${show(c.from)} -> ${show(c.to)} names an unknown component, skipped`,
        );
        continue;
      }
      if (from === to) continue;
      const set = allowed.get(from.path) ?? new Set<string>();
      set.add(to.path);
      allowed.set(from.path, set);
    }
    const subtree = (n: Node, into: Set<string>): void => {
      into.add(n.path);
      for (const ch of n.children) subtree(ch, into);
    };
    // A parent's glob covers its children's files, so a component always may use its own descendants.
    const own = (n: Node): Set<string> => {
      const out = new Set<string>();
      for (const ch of n.children) subtree(ch, out);
      return out;
    };
    const mayOf = (n: Node): Set<string> => {
      const out = new Set<string>(n.parent === null ? [] : mayOf(n.parent));
      for (const t of allowed.get(n.path) ?? []) subtree(nodes.get(t) as Node, out);
      return out;
    };
    for (const n of nodes.values()) {
      const globs: string[] = [];
      for (const pat of n.patterns) {
        const g = signatureGlobs(pat, namespace);
        if (g === null) warnings.push(`${file}: pattern ${show(pat)} in ${show(n.path)} not imported`);
        else globs.push(...g);
      }
      keys.add(`${prefix}${n.path}`);
      drafts.push({
        key: `${prefix}${n.path}`,
        name: n.path,
        globs,
        mayUse: [...mayOf(n), ...own(n)].filter((x) => x !== n.path).map((x) => `${prefix}${x}`),
      });
    }
  }
  if (unknown.length > 0) {
    warnings.push(`${file}: not imported (no rule form for it): ${unknown.join(", ")}`);
  }
  return { groups: buildGroups("sonar", drafts, warnings), warnings };
}

/** SonarQube intended architecture: components become groups (nested ones `parent-child`), constraints become `mayUse`. */
export const sonarArchitecture: RuleImporter = {
  id: "sonar",
  detect: (root) => [...detectFiles(root, FILES, /./), ...detectFiles(root, YAML_FILES, /./)],
  import: importFile,
};
