import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type CodePlumbConfig, loadConfig } from "../../config/index.js";
import { isIndexable, isSensitive, listRepoFiles, listTrackedFiles } from "../../discover/index.js";
import { languageOfPath } from "../../lang/index.js";
import type { CodePlumbPaths } from "../../paths/index.js";
import type { Lang } from "../../types.js";

/** A source file or manifest larger than this is not read (spec section 14, "Linter inventory"). */
const MAX_BYTES = 256 * 1024;

export type LinterTool =
  | "eslint"
  | "biome"
  | "oxlint"
  | "ruff"
  | "golangci-lint"
  | "clippy"
  | "clj-kondo"
  | "checkstyle"
  | "pmd"
  | "dotnet-analyzers";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface LinterEntry {
  tool: LinterTool;
  langs: Lang[];
  /** Repo-relative config files of this tool. */
  config: string[];
  /** A manifest or a config names the tool. */
  declared: boolean;
  /** The installed executable: repo-relative when it is inside the repo, else absolute. */
  binary?: string;
  /** CodePlumb can run it: a runnable tool with a `binary`. */
  runnable: boolean;
}

export interface LinterInventory {
  languages: { lang: Lang; files: number }[];
  linters: LinterEntry[];
  packageManager?: PackageManager;
}

export interface LinterInventoryOptions {
  /** Where `PATH` and `HOME` are read from; `process.env` when absent. */
  env?: NodeJS.ProcessEnv;
  /** `false`: the files are not counted and `languages` is empty (a hook has no time for it). */
  languages?: boolean;
  /** The configuration whose `exclude` list applies to `languages`; the global one and ignore.json when absent. */
  config?: CodePlumbConfig;
}

interface Tool {
  langs: Lang[];
  /** Executable name; none for a tool that is part of a build. */
  bin?: string;
  runnable: boolean;
  /** A file that configures the tool, by repo-relative path. */
  isConfig?: (rel: string, name: string) => boolean;
}

const named =
  (re: RegExp) =>
  (_rel: string, name: string): boolean =>
    re.test(name);

const TOOLS: Record<LinterTool, Tool> = {
  eslint: {
    langs: ["typescript"],
    bin: "eslint",
    runnable: true,
    isConfig: named(/^(?:\.eslintrc(?:\.(?:js|cjs|json|ya?ml))?|eslint\.config\.[cm]?[jt]s)$/),
  },
  biome: { langs: ["typescript"], bin: "biome", runnable: true, isConfig: named(/^\.?biome\.jsonc?$/) },
  oxlint: {
    langs: ["typescript"],
    bin: "oxlint",
    runnable: true,
    isConfig: named(/^(?:\.oxlintrc\.jsonc?|oxlint\.config\.ts)$/),
  },
  ruff: { langs: ["python"], bin: "ruff", runnable: true, isConfig: named(/^\.?ruff\.toml$/) },
  "golangci-lint": {
    langs: ["go"],
    bin: "golangci-lint",
    runnable: true,
    isConfig: named(/^\.golangci\.(?:ya?ml|toml|json)$/),
  },
  clippy: { langs: ["rust"], bin: "cargo-clippy", runnable: true, isConfig: named(/^\.?clippy\.toml$/) },
  "clj-kondo": {
    langs: ["clojure"],
    bin: "clj-kondo",
    runnable: true,
    isConfig: (rel) => rel === ".clj-kondo/config.edn" || rel.endsWith("/.clj-kondo/config.edn"),
  },
  checkstyle: {
    langs: ["java"],
    bin: "checkstyle",
    runnable: false,
    isConfig: named(/^(?:checkstyle(?:[-_]checks)?|google_checks|sun_checks)\.xml$/),
  },
  pmd: {
    langs: ["java"],
    bin: "pmd",
    runnable: false,
    isConfig: (rel, name) => /^pmd(?:[-_]?ruleset)?\.xml$/.test(name) || /(?:^|\/)pmd\/[^/]+\.xml$/.test(rel),
  },
  "dotnet-analyzers": { langs: ["csharp"], runnable: false },
};

const TOOL_IDS = (Object.keys(TOOLS) as LinterTool[]).sort();

/** What one manifest says about one tool: it names it, and it may also hold its configuration. */
interface Mention {
  tool: LinterTool;
  config: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    return isObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

const NPM_PACKAGES: [string, LinterTool][] = [
  ["eslint", "eslint"],
  ["@biomejs/biome", "biome"],
  ["oxlint", "oxlint"],
];

function packageJson(text: string): Mention[] {
  const json = parseJson(text);
  if (json === undefined) return [];
  const out: Mention[] = [];
  if (isObject(json.eslintConfig)) out.push({ tool: "eslint", config: true });
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const deps = json[field];
    if (!isObject(deps)) continue;
    for (const [name, tool] of NPM_PACKAGES) {
      if (Object.hasOwn(deps, name)) out.push({ tool, config: false });
    }
  }
  return out;
}

/** A TOML line without its comment (a `#` outside a quoted string). */
function tomlCode(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote !== "") {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

/** The `[` a line opens less those it closes, outside quoted strings. */
function bracketBalance(code: string): number {
  const bare = code.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, "");
  return bare.split("[").length - bare.split("]").length;
}

/** Calls `visit` for each line of a TOML file with the table and key it belongs to; multi-line strings are skipped. */
function tomlLines(text: string, visit: (table: string, key: string, code: string) => void): void {
  let table = "";
  let key = "";
  let block = "";
  let depth = 0;
  for (const line of text.split("\n")) {
    if (block !== "") {
      if (line.includes(block)) block = "";
      continue;
    }
    const code = tomlCode(line).trim();
    for (const q of ['"""', "'''"]) {
      if (code.split(q).length % 2 === 0) block = q;
    }
    // A line inside an open array is a value: it starts no table and names no key.
    const inArray = depth > 0;
    depth = Math.max(0, depth + bracketBalance(code));
    if (inArray) {
      visit(table, key, code);
      continue;
    }
    if (code.startsWith("[") && code.endsWith("]") && !code.includes("=") && !code.includes(",")) {
      table = code.replace(/[[\]"'\s]/g, "");
      key = "";
    } else {
      const eq = code.indexOf("=");
      const left = eq < 0 ? "" : code.slice(0, eq).trim();
      if (/^[A-Za-z0-9_."'-]+$/.test(left)) key = left.replace(/["']/g, "");
    }
    visit(table, key, code);
  }
}

/** A PEP 508 requirement string that names `ruff` itself. */
const RUFF_REQUIREMENT = /["']ruff\s{0,4}(?:["'[<>=!~;@(])/i;

function pyproject(text: string): Mention[] {
  let config = false;
  let declared = false;
  tomlLines(text, (table, key, code) => {
    if (table === "tool.ruff" || table.startsWith("tool.ruff.") || key.startsWith("tool.ruff."))
      config = true;
    const requirements =
      (table === "project" && key === "dependencies") ||
      table === "project.optional-dependencies" ||
      table === "dependency-groups" ||
      table === "tool.uv" ||
      table === "tool.pdm.dev-dependencies";
    if (requirements && RUFF_REQUIREMENT.test(code)) declared = true;
    if (
      /^tool\.poetry\.(?:group\.[^.]+\.)?(?:dev-)?dependencies$/.test(table) &&
      key.toLowerCase() === "ruff"
    )
      declared = true;
  });
  return config || declared ? [{ tool: "ruff", config }] : [];
}

function cargoToml(text: string): Mention[] {
  let found = false;
  tomlLines(text, (table, key) => {
    if (/^(?:workspace\.)?lints\.clippy(?:\.|$)/.test(table)) found = true;
    if ((table === "lints" || table === "workspace.lints") && /^clippy(?:\.|$)/.test(key)) found = true;
  });
  return found ? [{ tool: "clippy", config: true }] : [];
}

const GOLANGCI = "github.com/golangci/golangci-lint";

function goMod(text: string): Mention[] {
  for (const line of text.split("\n")) {
    const tokens = (line.split("//", 1)[0] as string).split(/\s+/);
    if (tokens.some((t) => t === GOLANGCI || t.startsWith(`${GOLANGCI}/`)))
      return [{ tool: "golangci-lint", config: false }];
  }
  return [];
}

/** `text` without its `open`...`close` comments, in one pass; an unclosed comment runs to the end. */
function withoutBlocks(text: string, open: string, close: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const from = text.indexOf(open, at);
    if (from < 0) return out + text.slice(at);
    out += `${text.slice(at, from)} `;
    const to = text.indexOf(close, from + open.length);
    if (to < 0) return out;
    at = to + close.length;
  }
}

function pomXml(text: string): Mention[] {
  const xml = withoutBlocks(text, "<!--", "-->");
  return (["checkstyle", "pmd"] as const)
    .filter((tool) => new RegExp(`<artifactId>\\s*maven-${tool}-plugin\\s*</artifactId>`).test(xml))
    .map((tool) => ({ tool, config: true }));
}

/** The ways a Gradle script applies a plugin or configures it, on one trimmed line. */
const gradleLine = (tool: string): RegExp[] => [
  new RegExp(`\\bid[ \\t]{0,8}\\(?[ \\t]{0,8}["']${tool}["']`),
  new RegExp(`\\bplugin[ \\t]{0,8}[:=][ \\t]{0,8}["']${tool}["']`),
  new RegExp(`^\`?${tool}\`?(?:[ \\t]{0,8}\\{.*)?$`),
];

/** A Gradle script without its comments. A `/*` in a string (a glob) or after `//` opens none. */
function gradleCode(text: string): string {
  const unquoted = text.replace(/"[^"\n]*"|'[^'\n]*'/g, (s) =>
    s.includes("/*") || s.includes("//") ? '""' : s,
  );
  const lines = unquoted.split("\n").map((line) => {
    const at = line.indexOf("//");
    if (at < 0 || line.slice(0, at).includes("/*")) return line;
    const comment = line.slice(at + 2);
    return comment.includes("/*") && !comment.includes("*/") ? line.slice(0, at) : line;
  });
  return withoutBlocks(lines.join("\n"), "/*", "*/");
}

function gradle(text: string): Mention[] {
  const lines = gradleCode(text)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => !l.startsWith("//"));
  return (["checkstyle", "pmd"] as const)
    .filter((tool) => {
      const res = gradleLine(tool);
      return lines.some((l) => res.some((re) => re.test(l)));
    })
    .map((tool) => ({ tool, config: true }));
}

const ANALYSIS_PROPERTY =
  /<(?:AnalysisLevel|AnalysisMode|CodeAnalysisRuleSet)[\s>]|<(?:EnableNETAnalyzers|EnforceCodeStyleInBuild)(?:\s[^<>]{0,200})?>\s*true\s*</i;
const ANALYZER_PACKAGE = /^(?:.*\.analyzers|sonaranalyzer\.csharp|microsoft\.codeanalysis\.netanalyzers)$/i;

function msbuild(text: string): Mention[] {
  const xml = withoutBlocks(text, "<!--", "-->");
  const found =
    ANALYSIS_PROPERTY.test(xml) ||
    [...xml.matchAll(/\bInclude[ \t]{0,4}=[ \t]{0,4}"([^"<>]{1,200})"/g)].some((m) =>
      ANALYZER_PACKAGE.test(m[1] as string),
    );
  return found ? [{ tool: "dotnet-analyzers", config: true }] : [];
}

function editorconfig(text: string): Mention[] {
  const found = text.split("\n").some((l) => /^dotnet_(?:analyzer_)?diagnostic\./.test(l.trim()));
  return found ? [{ tool: "dotnet-analyzers", config: true }] : [];
}

function depsEdn(text: string): Mention[] {
  const found = text.split("\n").some((l) => (l.split(";", 1)[0] as string).includes("clj-kondo/clj-kondo"));
  return found ? [{ tool: "clj-kondo", config: false }] : [];
}

/** The reader of a manifest, by file name. */
function manifestReader(name: string): ((text: string) => Mention[]) | undefined {
  if (name === "package.json") return packageJson;
  if (name === "pyproject.toml") return pyproject;
  if (name === "Cargo.toml") return cargoToml;
  if (name === "go.mod") return goMod;
  if (name === "pom.xml") return pomXml;
  if (name === "build.gradle" || name === "build.gradle.kts") return gradle;
  if (name === "Directory.Build.props" || name.endsWith(".csproj")) return msbuild;
  if (name === ".editorconfig") return editorconfig;
  if (name === "deps.edn") return depsEdn;
  return undefined;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const inside = (root: string, abs: string): boolean => abs.startsWith(root + path.sep);
const posix = (p: string): string => p.split(path.sep).join("/");
const parentOf = (rel: string): string => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");

/** The absolute path of a tracked file that may be read: not sensitive, not too large, not linked out of the repo. */
function readable(realRoot: string, rel: string): string | undefined {
  if (isSensitive(rel)) return undefined;
  try {
    const real = fs.realpathSync(path.join(realRoot, rel));
    if (!inside(realRoot, real) || isSensitive(posix(path.relative(realRoot, real)))) return undefined;
    const st = fs.statSync(real);
    return st.isFile() && st.size <= MAX_BYTES ? real : undefined;
  } catch {
    return undefined;
  }
}

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * A path as a file system that ignores case and Unicode form may match it: `ſ` is `s` there. It folds more than
 * any one file system does, so at worst a binary is not trusted.
 */
const fold = (p: string): string => p.normalize("NFKD").toUpperCase().toLowerCase();

/** The name `dir` holds for the entry that `name` opens, which differs where the file system folds names. */
function onDiskName(dir: string, name: string): string {
  const entries = fs.readdirSync(dir);
  if (entries.includes(name)) return name;
  const { dev, ino } = fs.lstatSync(path.join(dir, name));
  const opens = (e: string): boolean => {
    const st = fs.lstatSync(path.join(dir, e));
    return st.dev === dev && st.ino === ino;
  };
  return entries.find((e) => fold(e) === fold(name)) ?? entries.find(opens) ?? name;
}

/** `rel` with each part spelled as the disk holds it. Links keep their own names. */
function onDiskPath(root: string, rel: string): string {
  let dir = root;
  return rel
    .split("/")
    .map((part) => {
      const name = onDiskName(dir, part);
      dir = path.join(dir, part);
      return name;
    })
    .join("/");
}

/** Whether git tracks `rel` or a directory above it. `tracked` holds folded paths. */
function isTracked(tracked: ReadonlySet<string>, rel: string): boolean {
  const parts = fold(rel).split("/");
  return parts.some((_, i) => tracked.has(parts.slice(0, i + 1).join("/")));
}

/** `file` as the inventory reports it, or undefined when it is not an installed executable. */
function installed(
  roots: readonly string[],
  tracked: ReadonlySet<string> | undefined,
  file: string,
): string | undefined {
  if (!executable(file)) return undefined;
  let real: string;
  try {
    real = fs.realpathSync.native(file);
  } catch {
    return undefined;
  }
  let shown: string | undefined;
  // Both the path and what it links to: neither may be a file the repo ships.
  for (const candidate of [file, real]) {
    const root = roots.find((r) => inside(r, candidate));
    if (root === undefined) continue;
    const rel = posix(path.relative(root, candidate));
    // Without the tracked list nothing inside the repo can be trusted.
    if (tracked === undefined) return undefined;
    const disk = attempt(() => onDiskPath(root, rel));
    if (disk === undefined || isTracked(tracked, disk)) return undefined;
    shown ??= rel;
  }
  return shown ?? file;
}

/** The binary of a tool: the nearest `node_modules/.bin` or `.venv/bin` above `dirs`, then `PATH`. */
function findBinary(
  roots: readonly string[],
  tracked: ReadonlySet<string> | undefined,
  dirs: readonly string[],
  bin: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const root = roots[0] as string;
  const depth = (d: string): number => (d === "" ? 0 : d.split("/").length);
  const starts = dirs.length > 0 ? [...dirs].sort((a, b) => depth(a) - depth(b) || byText(a, b)) : [""];
  const seen = new Set<string>();
  for (const start of starts) {
    for (let dir = start; !seen.has(dir); dir = parentOf(dir)) {
      seen.add(dir);
      for (const local of ["node_modules/.bin", ".venv/bin"]) {
        const found = installed(roots, tracked, path.join(root, dir, local, bin));
        if (found !== undefined) return found;
      }
    }
  }
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    // A relative entry would resolve from the current directory, which may be the repository.
    if (!path.isAbsolute(dir)) continue;
    const found = installed(roots, tracked, path.join(dir, bin));
    if (found !== undefined) return found;
  }
  return undefined;
}

function countLanguages(root: string, config: CodePlumbConfig): LinterInventory["languages"] {
  const counts = new Map<Lang, number>();
  for (const rel of listRepoFiles(root)) {
    const lang = isIndexable(rel, config) ? languageOfPath(rel)?.id : undefined;
    if (lang !== undefined) counts.set(lang, (counts.get(lang) ?? 0) + 1);
  }
  return [...counts].map(([lang, files]) => ({ lang, files })).sort((a, b) => byText(a.lang, b.lang));
}

const LOCKFILES: [string, PackageManager][] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];

/** The root `packageManager` field, else the tracked lockfile at the root. */
function packageManager(realRoot: string, files: readonly string[]): PackageManager | undefined {
  const abs = files.includes("package.json") ? readable(realRoot, "package.json") : undefined;
  if (abs !== undefined) {
    const field = parseJson(fs.readFileSync(abs, "utf8"))?.packageManager;
    const name = typeof field === "string" ? /^(npm|pnpm|yarn|bun)(?:@|$)/.exec(field)?.[1] : undefined;
    if (name !== undefined) return name as PackageManager;
  }
  return LOCKFILES.find(([file]) => files.includes(file))?.[1];
}

/** The global configuration and ignore.json: the project layer lives in a data directory that takes git to find. */
function defaultConfig(root: string, env: NodeJS.ProcessEnv): CodePlumbConfig {
  const globalConfigPath = path.join(env.HOME || os.homedir(), ".codeplumb", "config.json");
  return loadConfig({ root, globalConfigPath, configPath: "" } as CodePlumbPaths);
}

function attempt<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/**
 * Which languages the repo holds, which linters it has for them and where their config is (spec section 14, "Linter
 * inventory"). Reads tracked files only; runs nothing but `git ls-files`. Never throws: what cannot be read is left out.
 */
export function linterInventory(root: string, options: LinterInventoryOptions = {}): LinterInventory {
  const env = options.env ?? process.env;
  const realRoot = attempt(() => fs.realpathSync.native(root));
  if (realRoot === undefined) return { languages: [], linters: [] };
  const roots = [...new Set([realRoot, path.resolve(root)])];
  const languages =
    options.languages === false
      ? []
      : attempt(() => countLanguages(realRoot, options.config ?? defaultConfig(realRoot, env)));
  const listed = attempt(() => listTrackedFiles(realRoot));
  const tracked = listed && new Set(listed.map(fold));
  const files = (listed ?? []).filter((f) => !/(?:^|\/)(?:node_modules|vendor)\//.test(f)).sort(byText);

  const config = new Map<LinterTool, Set<string>>(TOOL_IDS.map((t) => [t, new Set()]));
  const dirs = new Map<LinterTool, Set<string>>(TOOL_IDS.map((t) => [t, new Set()]));
  for (const rel of files) {
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    const configOf = TOOL_IDS.filter((t) => TOOLS[t].isConfig?.(rel, name));
    const reader = manifestReader(name);
    if (configOf.length === 0 && reader === undefined) continue;
    const abs = readable(realRoot, rel);
    if (abs === undefined) continue;
    const mentions = [
      ...configOf.map((tool) => ({ tool, config: true })),
      ...((reader && attempt(() => reader(fs.readFileSync(abs, "utf8")))) ?? []),
    ];
    for (const m of mentions) {
      dirs.get(m.tool)?.add(parentOf(rel));
      if (m.config) config.get(m.tool)?.add(rel);
    }
  }

  const linters: LinterEntry[] = [];
  for (const tool of TOOL_IDS) {
    const { bin, langs, runnable } = TOOLS[tool];
    const named = [...(dirs.get(tool) as Set<string>)];
    const binary = bin === undefined ? undefined : attempt(() => findBinary(roots, tracked, named, bin, env));
    const declared = named.length > 0;
    if (!declared && binary === undefined) continue;
    linters.push({
      tool,
      langs: [...langs],
      config: [...(config.get(tool) as Set<string>)].sort(byText),
      declared,
      ...(binary === undefined ? {} : { binary }),
      runnable: runnable && binary !== undefined,
    });
  }
  const manager = attempt(() => packageManager(realRoot, files));
  return {
    languages: languages ?? [],
    linters,
    ...(manager === undefined ? {} : { packageManager: manager }),
  };
}
