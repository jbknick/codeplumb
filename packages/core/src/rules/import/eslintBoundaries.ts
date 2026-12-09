import {
  buildGroups,
  type DraftGroup,
  detectFiles,
  findEntries,
  isObject,
  readConfigTree,
  show,
  stringList,
} from "./shared.js";
import type { ImportResult, RuleImporter } from "./types.js";

const FILES = [
  ".eslintrc.json",
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.cjs",
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "package.json",
];
const FLAT = /^eslint\.config\./;

interface Element {
  type: string;
  globs: string[];
}

/** An element pattern is a glob; `folder` mode (the default) matches the folder, so the group takes what is below it. */
function elementGlobs(pattern: string, mode: unknown): string {
  const p = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  if (mode === "file" || mode === "full" || p.endsWith("**")) return p;
  return `${p}/**`;
}

function readElements(entries: [string, unknown][], warnings: string[]): Element[] {
  const out: Element[] = [];
  for (const [, v] of entries) {
    if (!Array.isArray(v)) continue;
    for (const el of v) {
      if (!isObject(el) || typeof el.type !== "string" || el.type === "") continue;
      const patterns = typeof el.pattern === "string" ? [el.pattern] : stringList(el.pattern);
      if (patterns.length === 0) {
        warnings.push(`element ${show(el.type)}: no pattern, skipped`);
        continue;
      }
      out.push({ type: el.type, globs: patterns.map((p) => elementGlobs(p, el.mode)) });
    }
  }
  return out;
}

const hasTemplate = (s: string): boolean => s.includes("${");

/** The options object of a rule setting `["error", {...}]` or `[2, {...}]`; undefined when it has none or is off. */
function ruleOptions(setting: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(setting)) return undefined;
  const level = setting[0];
  if (level === "off" || level === 0) return undefined;
  const opts = setting[1];
  return isObject(opts) ? opts : undefined;
}

function importFile(file: string, root: string): ImportResult {
  const warnings: string[] = [];
  const { tree, unreadable, warning } = readConfigTree(root, file, "eslintConfig");
  const flat = FLAT.test(file);
  const manual = (why: string): ImportResult => ({
    groups: [],
    warnings: [
      `${file}: ${flat ? "flat config needs manual import" : why}`,
      ...(warning === undefined ? [] : [`${file}: ${warning}`]),
    ],
  });
  if (unreadable || tree === undefined) return manual("could not read the config");

  const elements = readElements(
    findEntries(tree, (k) => k === "boundaries/elements"),
    warnings,
  );
  if (elements.length === 0) return manual("no boundaries/elements found");
  const byType = new Map<string, Element>();
  for (const e of elements) if (!byType.has(e.type)) byType.set(e.type, e);
  const types = [...byType.keys()];

  const optionSets = findEntries(tree, (k) => k === "boundaries/element-types")
    .map(([, s]) => ruleOptions(s))
    .filter((o): o is Record<string, unknown> => o !== undefined);
  if (optionSets.length === 0)
    warnings.push(`${file}: no boundaries/element-types rule, groups have no mayUse`);

  const mayUse = new Map<string, Set<string> | null>(types.map((t) => [t, null]));
  for (const opts of optionSets) {
    const allowByDefault = opts.default !== "disallow";
    const rules = Array.isArray(opts.rules) ? opts.rules : [];
    for (const t of types) {
      let cur: Set<string> | null = mayUse.get(t) ?? null;
      let touched = false;
      for (const r of rules) {
        if (!isObject(r)) continue;
        if (!stringList(r.from).includes(t)) continue;
        for (const [list, allow] of [
          [r.allow, true],
          [r.disallow, false],
        ] as const) {
          for (const name of stringList(list)) {
            if (hasTemplate(name)) {
              warnings.push(`${file}: template ${show(name)} in a rule for ${show(t)} skipped`);
              continue;
            }
            if (!byType.has(name)) {
              if (name !== "*")
                warnings.push(`${file}: unknown element ${show(name)} in a rule for ${show(t)}`);
              continue;
            }
            cur ??= new Set(allowByDefault ? types : []);
            if (allow) cur.add(name);
            else cur.delete(name);
            touched = true;
          }
        }
      }
      if (!touched && !allowByDefault) cur ??= new Set();
      mayUse.set(t, cur);
    }
  }

  const drafts: DraftGroup[] = types.map((t) => ({
    key: t,
    name: t,
    globs: (byType.get(t) as Element).globs,
    mayUse: mayUse.get(t) === null ? null : [...(mayUse.get(t) as Set<string>)],
  }));
  return { groups: buildGroups("eslint-boundaries", drafts, warnings), warnings };
}

/** eslint-plugin-boundaries: `boundaries/elements` become groups, `boundaries/element-types` becomes `mayUse`. */
export const eslintBoundaries: RuleImporter = {
  id: "eslint-boundaries",
  detect: (root) => [
    ...detectFiles(
      root,
      FILES.slice(0, -1),
      /boundaries\/(?:elements|element-types)|eslint-plugin-boundaries/,
    ),
    ...detectFiles(root, ["package.json"], /"eslintConfig"[\s\S]*boundaries\/(?:elements|element-types)/),
  ],
  import: importFile,
};
