import fs from "node:fs";
import path from "node:path";
import {
  buildGroups,
  type DraftGroup,
  denyOnly,
  detectFiles,
  escapeKeepStars,
  forbidTarget,
  MAX_KEYS,
  MAX_PAIRS,
  show,
} from "./shared.js";
import type { ImportResult, RuleImporter } from "./types.js";

// import-linter (https://import-linter.readthedocs.io/en/stable/contract_types.html): contracts live in `setup.cfg`
// and `.importlinter` (INI, `[importlinter]` and `[importlinter:contract:<id>]`), `pyproject.toml`
// (`[tool.importlinter]` and `[[tool.importlinter.contracts]]`) or `importlinter.toml` (`[[contracts]]`). They are
// read line by line, never executed.

/**
 * import-linter looks for its configuration in these files, in this order, and uses the first one that holds any
 * (https://import-linter.readthedocs.io/en/stable/get_started/configure/); the others are ignored.
 */
const FILES = ["setup.cfg", ".importlinter", "pyproject.toml", "importlinter.toml"];
/** What makes a file hold import-linter configuration: its section (INI, `pyproject.toml`) or its top-level keys. */
const HAS_CONFIG: Record<string, RegExp> = {
  "setup.cfg": /^\[importlinter\]/m,
  ".importlinter": /^\[importlinter\]/m,
  "pyproject.toml": /^\[\[?tool\.importlinter[.\]]/m,
  "importlinter.toml": /^(?:root_packages?\s*=|\[tool\.importlinter\])/m,
};
const MAX_LINE = 5000;
const MAX_SECTIONS = 1000;
const MAX_VALUES = 2000;
const MAX_MODULE = 200;

interface RawContract {
  /** `name` field, or the section id. */
  name: string;
  fields: Map<string, string[]>;
}
interface Parsed {
  contracts: RawContract[];
}

const lines = (text: string): string[] => text.split("\n");

function push(fields: Map<string, string[]>, key: string, vals: string[]): void {
  const cur = fields.get(key) ?? [];
  for (const v of vals) if (cur.length < MAX_VALUES) cur.push(v);
  fields.set(key, cur);
}

/** `.importlinter` and `setup.cfg`: sections, `key = value` or `key: value`, indented lines continue the value. */
function parseIni(text: string): Parsed {
  const out: Parsed = { contracts: [] };
  let fields: Map<string, string[]> | null = null;
  let lastKey = "";
  let sections = 0;
  for (const raw of lines(text)) {
    if (raw.length > MAX_LINE) continue;
    const line = raw.replace(/\r$/, "");
    const t = line.trim();
    if (t === "" || t.startsWith("#") || t.startsWith(";")) continue;
    const indented = line.startsWith(" ") || line.startsWith("\t");
    if (!indented && t.startsWith("[") && t.endsWith("]")) {
      const name = t.slice(1, -1).trim();
      lastKey = "";
      fields = null;
      if (sections++ >= MAX_SECTIONS) break;
      if (name.startsWith("importlinter:contract:")) {
        fields = new Map();
        out.contracts.push({ name: name.slice("importlinter:contract:".length), fields });
      }
      continue;
    }
    if (fields === null) continue;
    if (indented && lastKey !== "") {
      push(fields, lastKey, [t]);
      continue;
    }
    const eq = t.indexOf("=");
    const co = t.indexOf(":");
    const idx = eq < 0 ? co : co < 0 ? eq : Math.min(eq, co);
    if (idx <= 0) continue;
    lastKey = t.slice(0, idx).trim().toLowerCase();
    const val = t.slice(idx + 1).trim();
    if (!fields.has(lastKey)) fields.set(lastKey, []);
    if (val !== "") push(fields, lastKey, [val]);
  }
  return out;
}

/** The string literals of one TOML value, tracking `[`/`]` depth across lines. Linear; unterminated strings end at the line. */
function scanToml(line: string, depth: number, strings: string[]): number {
  let i = 0;
  let d = depth;
  while (i < line.length) {
    const c = line.charAt(i);
    if (c === '"' || c === "'") {
      let j = i + 1;
      let s = "";
      while (j < line.length && line.charAt(j) !== c) {
        if (c === '"' && line.charAt(j) === "\\" && j + 1 < line.length) {
          s += line.charAt(j + 1);
          j += 2;
        } else {
          s += line.charAt(j);
          j++;
        }
      }
      if (strings.length < MAX_VALUES) strings.push(s);
      i = j + 1;
    } else if (c === "#") {
      break;
    } else {
      if (c === "[") d++;
      else if (c === "]") d--;
      i++;
    }
  }
  return d;
}

/**
 * `pyproject.toml` (`[[tool.importlinter.contracts]]`) and `importlinter.toml` (`[[contracts]]`), with string,
 * string-array and boolean values.
 */
function parseToml(text: string, contractsTables: readonly string[]): Parsed {
  const out: Parsed = { contracts: [] };
  let fields: Map<string, string[]> | null = null;
  const all = lines(text);
  let sections = 0;
  for (let n = 0; n < all.length; n++) {
    const line = (all[n] as string).replace(/\r$/, "");
    if (line.length > MAX_LINE) continue;
    const t = line.trim();
    if (t === "" || t.startsWith("#")) continue;
    if (t.startsWith("[")) {
      if (sections++ >= MAX_SECTIONS) break;
      const head = t.startsWith("[[") ? t.slice(2).split("]]")[0] : t.slice(1).split("]")[0];
      const name = (head ?? "").trim();
      if (contractsTables.includes(name)) {
        fields = new Map();
        out.contracts.push({ name: String(out.contracts.length + 1), fields });
      } else fields = null;
      continue;
    }
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const key = t
      .slice(0, eq)
      .trim()
      .replace(/^["']|["']$/g, "")
      .toLowerCase();
    const strings: string[] = [];
    let depth = scanToml(t.slice(eq + 1), 0, strings);
    const bool = /^(true|false)\b/i.exec(t.slice(eq + 1).trim());
    if (strings.length === 0 && bool !== null) strings.push((bool[1] as string).toLowerCase());
    // A multi-line array continues until its brackets close; each pass consumes a line, so this ends.
    while (depth > 0 && n + 1 < all.length) {
      n++;
      const more = (all[n] as string).replace(/\r$/, "");
      if (more.length > MAX_LINE) continue;
      depth = scanToml(more, depth, strings);
    }
    if (fields !== null) push(fields, key, strings);
  }
  return out;
}

/** A dotted Python module as globs: `a.b` is `a/b/**` and `a/b.py`; `*` stays a wildcard. `null` when it is not a module name. */
export function moduleGlobs(mod: string, prefix: string, asPackage = true): string[] | null {
  if (mod === "" || mod.length > MAX_MODULE) return null;
  const segs = mod.split(".");
  for (const s of segs) if (s === "" || s.includes("/") || s.includes("\\")) return null;
  const p = prefix + segs.map(escapeKeepStars).join("/");
  // Without its descendants, a package is its `__init__.py` only.
  return asPackage ? [`${p}/**`, `${p}.py`] : [`${p}/__init__.py`, `${p}.py`];
}

/** Splits `a | b` or `a : b` into names; `independent` when `|` was used. */
function layerParts(el: string): { names: string[]; independent: boolean } {
  const independent = el.includes("|");
  const names = el
    .split(/[|:]/)
    .map((x) =>
      x
        .trim()
        .replace(/^\((.*)\)$/, "$1")
        .trim(),
    )
    .filter((x) => x !== "");
  return { names, independent };
}

const first = (c: RawContract, k: string): string | undefined => c.fields.get(k)?.[0];
const list = (c: RawContract, k: string): string[] =>
  (c.fields.get(k) ?? [])
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter((v) => v !== "");

const isTrue = (c: RawContract, k: string): boolean => first(c, k)?.toLowerCase() === "true";

/** A module of a contract: `package` includes its descendants (the default), otherwise only the module itself. */
interface Mod {
  name: string;
  asPackage: boolean;
}
const modKey = (m: Mod): string => (m.asPackage ? m.name : `${m.name} (module only)`);

function importFile(file: string, root: string): ImportResult {
  const warnings: string[] = [];
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, file), "utf8");
  } catch {
    return { groups: [], warnings: [`${file}: needs manual import`] };
  }
  const parsed = file.endsWith(".toml")
    ? parseToml(
        text,
        file === "importlinter.toml"
          ? ["contracts", "tool.importlinter.contracts"]
          : ["tool.importlinter.contracts"],
      )
    : parseIni(text);
  if (parsed.contracts.length === 0) {
    return { groups: [], warnings: [`${file}: no import-linter contracts found, needs manual import`] };
  }

  const keys = new Map<string, Mod>();
  const forbid = new Map<string, Set<string>>();
  const note = (names: string[], asPackage = true): string[] => {
    const mods = names.map((name): Mod => ({ name, asPackage }));
    for (const m of mods) if (keys.size < MAX_KEYS) keys.set(modKey(m), m);
    return mods.map(modKey);
  };

  for (const c of parsed.contracts) {
    const label = show(first(c, "name") ?? c.name);
    const type = (first(c, "type") ?? "").toLowerCase();
    // Options this importer does not read. Each line says which way the check then differs from import-linter.
    for (const k of ["ignore_imports", "ignored_imports", "allowed_imports"]) {
      if (c.fields.has(k)) {
        warnings.push(
          `${file}: contract ${label}: ${k} is not imported, so CodePlumb also reports the imports it lists, which import-linter does not`,
        );
      }
    }
    if (isTrue(c, "exhaustive")) {
      warnings.push(
        `${file}: contract ${label}: exhaustive is not checked, so a module outside the layers is not reported, which import-linter does`,
      );
    }
    if (c.fields.has("allow_indirect_imports")) {
      warnings.push(
        `${file}: contract ${label}: allow_indirect_imports is not read; CodePlumb checks direct imports only, so the indirect chains import-linter reports by default are not reported`,
      );
    }
    const pairs: [string, string][] = [];
    if (type === "layers") {
      const containers = list(c, "containers");
      const cs = containers.length === 0 ? [""] : containers;
      const layers = (c.fields.get("layers") ?? []).map(layerParts).filter((l) => l.names.length > 0);
      for (const container of cs) {
        const full = (n: string): string => (container === "" ? n : `${container}.${n}`);
        layers.forEach((layer, i) => {
          for (const m of layer.names.map(full)) {
            note([m]);
            for (const lower of layers.slice(0, i)) for (const h of lower.names.map(full)) pairs.push([m, h]);
            if (layer.independent) for (const o of layer.names.map(full)) pairs.push([m, o]);
          }
        });
      }
    } else if (type === "forbidden") {
      // `as_packages = false`: only the listed modules themselves, not their descendants.
      const asPackage = first(c, "as_packages")?.toLowerCase() !== "false";
      const src = note(list(c, "source_modules"), asPackage);
      const dst = note(list(c, "forbidden_modules"), asPackage);
      for (const s of src) for (const d of dst) pairs.push([s, d]);
    } else if (type === "independence") {
      const mods = note(list(c, "modules"));
      for (const a of mods) for (const b of mods) pairs.push([a, b]);
    } else {
      warnings.push(`${file}: contract ${label}: type ${show(type)} not imported`);
      continue;
    }
    if (pairs.length > MAX_PAIRS) {
      warnings.push(`${file}: contract ${label}: over ${MAX_PAIRS} module pairs, not imported`);
      continue;
    }
    for (const [s, t] of pairs) forbidTarget(forbid, s, t);
  }

  const universe = [...keys.keys()].sort();
  if (keys.size >= MAX_KEYS) warnings.push(`${file}: kept the first ${MAX_KEYS} modules`);
  // `src/<package>` layout: a package that is not at the root but is under `src/`.
  const prefixFor = (mod: string): string => {
    const top = mod.split(".")[0] ?? "";
    if (top === "" || top.includes("*")) return "";
    const exists = (p: string): boolean => fs.existsSync(path.join(root, p));
    return !exists(top) && !exists(`${top}.py`) && exists(`src/${top}`) ? "src/" : "";
  };
  const drafts: DraftGroup[] = [];
  for (const key of universe) {
    const mod = keys.get(key) as Mod;
    const globs = moduleGlobs(mod.name, prefixFor(mod.name), mod.asPackage);
    if (globs === null) {
      warnings.push(`${file}: module ${show(mod.name)} is not a module name, skipped`);
      continue;
    }
    drafts.push({ key, name: key, globs, ...denyOnly(key, forbid) });
  }
  return { groups: buildGroups("import-linter", drafts, warnings), warnings };
}

/** import-linter: `layers`, `forbidden` and `independence` contracts; a module's group is its package and its module file. */
export const importLinter: RuleImporter = {
  id: "import-linter",
  // Only the first file that holds configuration, as import-linter does.
  detect: (root) => {
    for (const f of FILES) {
      const hit = detectFiles(root, [f], HAS_CONFIG[f] as RegExp);
      if (hit.length > 0) return hit;
    }
    return [];
  },
  import: importFile,
};
