import fs from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { isJsPath } from "../lang/typescript/dialect.js";
import { readJsonc } from "../workspace/index.js";
import type { PlanContext, Shard } from "./run.js";

/** Files per scip-typescript program when `precise.shardFiles` is unset (spec section 11). */
export const DEFAULT_SHARD_FILES = 4000;

const posix = (p: string): string => p.split(path.sep).join("/");

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** A tsconfig for `base`: the path, the path plus `.json`, or the `tsconfig.json` of a directory. */
function configAt(base: string): string | null {
  for (const c of [base, `${base}.json`, path.join(base, "tsconfig.json")]) if (isFile(c)) return c;
  return null;
}

/** The tsconfig files a config extends, or null when one of them is not a file on disk (a bare name only through `node_modules`). */
function parentsOf(file: string, json: { extends?: unknown }): string[] | null {
  const dir = path.dirname(file);
  const ext = json.extends;
  const specs = typeof ext === "string" ? [ext] : Array.isArray(ext) ? ext : [];
  const parents: string[] = [];
  for (const spec of specs) {
    if (typeof spec !== "string") return null;
    let parent: string | null = null;
    if (spec.startsWith(".") || path.isAbsolute(spec)) parent = configAt(path.resolve(dir, spec));
    else {
      for (let d = dir; !parent; d = path.dirname(d)) {
        parent = configAt(path.join(d, "node_modules", spec));
        if (path.dirname(d) === d) break;
      }
    }
    if (!parent) return null;
    parents.push(parent);
  }
  return parents;
}

/** Whether every `extends` of the chain from `file` is a file on disk (a bare one only through `node_modules`). */
export function extendsResolves(file: string, stack: string[] = []): boolean {
  if (stack.includes(file)) return true;
  const json = readJsonc(file) as { extends?: unknown } | null;
  if (!json) return false;
  const parents = parentsOf(file, json);
  if (!parents) return false;
  return parents.every((p) => extendsResolves(p, [...stack, file]));
}

interface ChainInfo {
  allowJs?: boolean;
  /** The chain sets `include` or `files` (otherwise the project covers the folder of the config that extends it). */
  hasInputs: boolean;
}

/** `allowJs` and the presence of `include`/`files` as TypeScript merges them: the config's own value wins, then the last parent that sets one. */
function chainInfo(file: string, stack: string[] = [], budget = { n: 50 }): ChainInfo {
  const json = readJsonc(file) as {
    extends?: unknown;
    include?: unknown;
    files?: unknown;
    compilerOptions?: { allowJs?: unknown };
  } | null;
  if (!json || stack.includes(file) || budget.n-- <= 0) return { hasInputs: false };
  const own = json.compilerOptions?.allowJs;
  let allowJs = typeof own === "boolean" ? own : undefined;
  let hasInputs = Array.isArray(json.include) || Array.isArray(json.files);
  const parents = parentsOf(file, json) ?? [];
  for (const p of [...parents].reverse()) {
    const info = chainInfo(p, [...stack, file], budget);
    allowJs ??= info.allowJs;
    hasInputs ||= info.hasInputs;
  }
  return { ...(allowJs === undefined ? {} : { allowJs }), hasInputs };
}

/** A repo-relative folder that is safe to hand to the indexer: no `..`, NUL or `-` segment, and no symlink out of the repo. */
function safeConfig(root: string, cfg: string): boolean {
  const rel = path.relative(root, cfg);
  if (rel === "" || path.isAbsolute(rel) || rel.includes("\0")) return false;
  if (rel.split(path.sep).some((seg) => seg === ".." || seg.startsWith("-"))) return false;
  try {
    const real = path.relative(fs.realpathSync(root), fs.realpathSync(cfg));
    return !(real.startsWith("..") || path.isAbsolute(real));
  } catch {
    return false;
  }
}

type TsconfigJson = {
  extends?: unknown;
  include?: unknown;
  exclude?: unknown;
  files?: unknown;
  references?: unknown;
  compilerOptions?: { allowJs?: unknown; outDir?: unknown };
};

/** The configs a config's `references` point at (a folder means its `tsconfig.json`), existing files only. */
function referencesOf(file: string): string[] {
  const json = readJsonc(file) as TsconfigJson | null;
  const refs = Array.isArray(json?.references) ? json.references : [];
  const out: string[] = [];
  for (const r of refs) {
    const p = r && typeof r === "object" ? (r as { path?: unknown }).path : undefined;
    if (typeof p !== "string") continue;
    const cfg = configAt(path.resolve(path.dirname(file), p));
    if (cfg) out.push(cfg);
  }
  return out;
}

/** The config lists no input of its own (`files: []` and no non-empty `include`): a solution config that only has references. */
function onlyReferences(file: string): boolean {
  const json = readJsonc(file) as TsconfigJson | null;
  if (!json || referencesOf(file).length === 0) return false;
  const files = Array.isArray(json.files) ? json.files : undefined;
  const include = Array.isArray(json.include) ? json.include : undefined;
  return (
    (files !== undefined && files.length === 0 && (include === undefined || include.length === 0)) ||
    (include !== undefined && include.length === 0 && (files === undefined || files.length === 0))
  );
}

/** TypeScript's template for the folder of the config it was given (TypeScript 5.5 and later). */
// biome-ignore lint/suspicious/noTemplateCurlyInString: the literal tsconfig template, not a placeholder
const CONFIG_DIR = "${configDir}";

/** An `include`, `exclude` or `files` entry as an absolute path: `${configDir}` is the folder of `cfg`, else relative to `dir`. */
function entryPath(cfg: string, dir: string, entry: string): string {
  return entry.includes(CONFIG_DIR)
    ? posix(path.resolve(entry.replaceAll(CONFIG_DIR, posix(path.dirname(cfg)))))
    : posix(path.resolve(dir, entry));
}

/**
 * The `compilerOptions` of the chain from `file` (merged as TypeScript merges them: the config's own value wins) whose
 * value uses `${configDir}`, with the folder of `file` in its place, for an overlay that extends `file`.
 */
function configDirOptions(file: string): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  const walk = (f: string, stack: string[]): void => {
    const json = readJsonc(f) as { extends?: unknown; compilerOptions?: unknown } | null;
    if (!json || stack.includes(f) || stack.length > 50) return;
    for (const p of parentsOf(f, json) ?? []) walk(p, [...stack, f]);
    if (json.compilerOptions && typeof json.compilerOptions === "object")
      Object.assign(merged, json.compilerOptions);
  };
  walk(file, []);
  const dir = JSON.stringify(posix(path.dirname(file))).slice(1, -1);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(merged)) {
    const text = JSON.stringify(v);
    if (text?.includes(CONFIG_DIR)) out[k] = JSON.parse(text.replaceAll(CONFIG_DIR, dir));
  }
  return out;
}

/**
 * The tsconfig to index a unit with: `cfg` itself, or, when the unit has JavaScript files and the config (through its
 * `extends`) does not enable `allowJs` (unset or false), a generated one in `<tmpDir>/<slot>/tsconfig.json` that extends the real one by
 * absolute path and adds `allowJs: true`, `checkJs: false`. Nothing is written into the tree.
 */
function withAllowJs(c: PlanContext, cfg: string, files: readonly string[], slot: string): string {
  if (!(files.some(isJsPath) && safeConfig(c.root, cfg))) return cfg;
  const info = chainInfo(cfg);
  if (info.allowJs === true) return cfg;
  const overlay: Record<string, unknown> = {
    extends: posix(cfg),
    compilerOptions: { ...configDirOptions(cfg), allowJs: true, checkJs: false },
  };
  // `include` of a config is relative to the config that sets it; with none in the chain the default is the folder of the overlay.
  if (!info.hasInputs) overlay.include = [`${posix(path.dirname(cfg))}/**/*`];
  // `${configDir}` is the folder of the config TypeScript is given, which is now the overlay's: the inputs that use it
  // are written into the overlay with the real config's folder in its place.
  for (const key of ["include", "exclude", "files"] as const) {
    const v = inherited(cfg, key);
    if (v?.value.some((e) => typeof e === "string" && e.includes(CONFIG_DIR)))
      overlay[key] = v.value
        .filter((e): e is string => typeof e === "string")
        .map((e) => entryPath(cfg, v.dir, e));
  }
  const file = path.join(c.tmpDir, slot, "tsconfig.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(overlay));
  return file;
}

/** The configs a solution config stands for: the configs it references, through nested solutions, in order. */
function solutionLeaves(cfg: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>([cfg]);
  const walk = (file: string): void => {
    for (const ref of referencesOf(file)) {
      if (seen.has(ref) || seen.size > 200) continue;
      seen.add(ref);
      if (onlyReferences(ref)) walk(ref);
      else out.push(ref);
    }
  };
  walk(cfg);
  return out;
}

/**
 * The tsconfigs to index a unit with. A solution config (`files: []`, only `references`) is replaced by the configs it
 * references, each through `withAllowJs`, because `references` is not inherited through `extends` and an overlay of it
 * would list no file. Any other config is `withAllowJs` of itself (scip-typescript follows its references). A config
 * whose `extends` chain does not resolve on disk (a shared config package that is not installed) is left out:
 * TypeScript fails it with TS6053 and scip-typescript indexes no file of it, so its files go to the rest shards.
 */
function projectsFor(c: PlanContext, cfg: string, files: readonly string[], slot: string): string[] {
  const needsOverlay = files.some(isJsPath) && safeConfig(c.root, cfg) && chainInfo(cfg).allowJs !== true;
  if (onlyReferences(cfg)) {
    const leaves = solutionLeaves(cfg);
    if (leaves.length === 0) return [cfg];
    const ok = leaves.filter((l) => extendsResolves(l));
    if (!needsOverlay && ok.length === leaves.length) return [cfg];
    return ok.map((l, i) => (needsOverlay ? withAllowJs(c, l, files, `${slot}-r${i + 1}`) : l));
  }
  if (!extendsResolves(cfg)) return [];
  return [needsOverlay ? withAllowJs(c, cfg, files, slot) : cfg];
}

/** The value of `key` from the config or the last config of its `extends` chain that sets it, with the folder it is relative to. */
function inherited(
  file: string,
  key: "include" | "exclude" | "files",
  stack: string[] = [],
): { value: unknown[]; dir: string } | undefined {
  const json = readJsonc(file) as TsconfigJson | null;
  if (!json || stack.includes(file) || stack.length > 50) return undefined;
  const own = json[key];
  if (Array.isArray(own)) return { value: own, dir: path.dirname(file) };
  const parents = parentsOf(file, json) ?? [];
  for (const p of [...parents].reverse()) {
    const v = inherited(p, key, [...stack, file]);
    if (v) return v;
  }
  return undefined;
}

const INCLUDE_EXTENSIONS = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/**
 * A path with a folder or file name that starts with `.` (`.storybook/main.ts`, `.eslintrc.cjs`): TypeScript's `include`
 * wildcards never match one, so a generated config lists it in `files`.
 */
const dotted = (rel: string): boolean => rel.split("/").some((seg) => seg.startsWith("."));

/** TypeScript's extension groups, each in priority order (`allSupportedExtensions` with `allowJs`). */
const EXTENSION_GROUPS = [
  [".ts", ".tsx", ".d.ts", ".js", ".jsx"],
  [".cts", ".d.cts", ".cjs"],
  [".mts", ".d.mts", ".mjs"],
];

/**
 * The files whose presence makes TypeScript drop `rel` from a wildcard `include`: the same name with an extension before
 * its own in its group (`foo.ts` for `foo.js`, `foo.js` for `foo.jsx`, `foo.mts` for `foo.mjs`), except a `.d.ts`
 * for a `.js` or `.jsx` (TypeScript's legacy rule keeps both). Listed in `files`, the file is kept.
 */
function shadowers(rel: string): string[] {
  const ext = [".d.ts", ".d.cts", ".d.mts"].find((e) => rel.endsWith(e)) ?? path.posix.extname(rel);
  const group = EXTENSION_GROUPS.find((g) => g.includes(ext));
  if (!group) return [];
  const stem = rel.slice(0, rel.length - ext.length);
  const out: string[] = [];
  for (const x of group) {
    if (x === ext) break;
    if (x === ".d.ts" && (ext === ".js" || ext === ".jsx")) continue;
    out.push(stem + x);
  }
  return out;
}

/**
 * Which repo files (relative to `root`) a tsconfig's own program takes, as TypeScript reads `files`, `include` and
 * `exclude` through `extends`, with JavaScript allowed (the overlay sets `allowJs`). An `include` entry without a
 * wildcard or extension is a folder. The default `include` is everything under the config's folder; the default
 * `exclude` is `node_modules`, `bower_components`, `jspm_packages` and `outDir`.
 */
function programMatcher(root: string, cfg: string): (rel: string) => boolean {
  const files = inherited(cfg, "files");
  const include = inherited(cfg, "include");
  const exclude = inherited(cfg, "exclude");
  const abs = (dir: string, p: string): string => posix(path.resolve(dir, p));
  const listed = new Set<string>(
    (files?.value ?? [])
      .filter((f): f is string => typeof f === "string")
      .map((f) => entryPath(cfg, files?.dir ?? "", f)),
  );
  const globs = (entries: { value: unknown[]; dir: string } | undefined, dirGlob: string): string[] =>
    (entries?.value ?? [])
      .filter((p): p is string => typeof p === "string")
      .map((p) => {
        const a = entryPath(cfg, entries?.dir ?? "", p);
        const last = a.slice(a.lastIndexOf("/") + 1);
        return /[*?]/.test(last) || /\.[A-Za-z0-9]+$/.test(last) ? a : `${a}/${dirGlob}`;
      });
  let inc = globs(include, "**/*");
  if (!include && !files) inc = [`${posix(path.dirname(cfg))}/**/*`];
  let exc = globs(exclude, "**");
  if (!exclude) {
    const json = readJsonc(cfg) as TsconfigJson | null;
    const outDir = json?.compilerOptions?.outDir;
    exc = [
      "node_modules",
      "bower_components",
      "jspm_packages",
      ...(typeof outDir === "string" ? [outDir] : []),
    ].map((d) => `${abs(path.dirname(cfg), d)}/**`);
  }
  const isInc = inc.length > 0 ? picomatch(inc, { dot: false }) : () => false;
  const isExc = exc.length > 0 ? picomatch(exc, { dot: true }) : () => false;
  const base = posix(root);
  const wild = (rel: string): boolean => {
    const a = `${base}/${rel}`;
    return INCLUDE_EXTENSIONS.test(rel) && isInc(a) && !isExc(a);
  };
  return (rel) => {
    if (listed.has(`${base}/${rel}`)) return true;
    if (!wild(rel)) return false;
    // A file of the same name with an extension of higher priority that the program takes drops this one.
    return !shadowers(rel).some((s) => (listed.has(`${base}/${s}`) || wild(s)) && isFile(path.join(root, s)));
  };
}

/** Whether `rel` is taken by the program of a config passed to scip-typescript, or of a project it references. */
function coveredBy(root: string, configs: readonly string[]): (rel: string) => boolean {
  const matchers: ((rel: string) => boolean)[] = [];
  const seen = new Set<string>();
  const add = (cfg: string): void => {
    if (seen.has(cfg) || seen.size > 200) return;
    seen.add(cfg);
    // TS6053: a config whose `extends` does not resolve gives scip-typescript no file.
    if (!extendsResolves(cfg)) return;
    matchers.push(programMatcher(root, cfg));
    for (const ref of referencesOf(cfg)) add(ref);
  };
  for (const cfg of configs) add(cfg);
  return (rel) => matchers.some((m) => m(rel));
}

/**
 * A shard for the files of the language that no planned program takes (outside every `include`, or under a tsconfig
 * nothing references): one generated tsconfig per `limit` files that lists them, with `allowJs`, so a script or test
 * folder outside the root program still gets a document. `paths` and `baseUrl` come from the root tsconfig.
 */
function restShards(c: PlanContext, rest: readonly string[], limit: number): Shard[] {
  const shards: Shard[] = [];
  const own = ownPaths(c.root);
  for (let i = 0; i < rest.length; i += limit) {
    const part = rest.slice(i, i + limit);
    const id = i === 0 ? "rest" : `rest${i / limit + 1}`;
    const compilerOptions: Record<string, unknown> = {
      allowJs: true,
      checkJs: false,
      jsx: "preserve",
      noEmit: true,
      skipLibCheck: true,
      ...own,
    };
    const file = path.join(c.tmpDir, id, "tsconfig.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ compilerOptions, files: part.map((f) => posix(path.join(c.root, f))) }),
    );
    shards.push({ id, cwd: c.root, args: ["index", file, "--output", c.out(id)], files: part.length });
  }
  return shards;
}

interface Unit {
  /** Package directory relative to the root (`""` for the files outside every package). */
  dir: string;
  files: string[];
  /** Listed file by file instead of by folder (a part of an oversize package, or the files outside every package). */
  explicit?: boolean;
}

/**
 * Greedy sequential packing of units into groups of at most `limit` files (an oversize unit is its own group). `fits`
 * says whether a unit may join a group.
 */
function pack(
  units: Unit[],
  limit: number,
  fits: (group: Unit[], u: Unit) => boolean = () => true,
): Unit[][] {
  const groups: Unit[][] = [];
  let cur: Unit[] = [];
  let n = 0;
  for (const u of units) {
    if (cur.length > 0 && (n + u.files.length > limit || !fits(cur, u))) {
      groups.push(cur);
      cur = [];
      n = 0;
    }
    cur.push(u);
    n += u.files.length;
  }
  if (cur.length > 0) groups.push(cur);
  return groups;
}

const count = (g: Unit[]): number => g.reduce((n, u) => n + u.files.length, 0);

/** `paths` and `baseUrl` of a tsconfig file and its `extends` chain, made absolute; child overrides parent. */
function configPaths(
  cfg: string,
  stack: string[] = [],
  budget = { n: 50 },
): { baseUrl?: string; paths?: Record<string, string[]> } {
  if (stack.includes(cfg) || budget.n-- <= 0) return {};
  const json = readJsonc(cfg) as {
    extends?: unknown;
    compilerOptions?: Record<string, unknown>;
  } | null;
  if (!json) return {};
  let baseUrl: string | undefined;
  let paths: Record<string, string[]> | undefined;
  for (const parent of parentsOf(cfg, json) ?? []) {
    const p = configPaths(parent, [...stack, cfg], budget);
    if (p.baseUrl) baseUrl = p.baseUrl;
    if (p.paths) paths = { ...paths, ...p.paths };
  }
  const dir = path.dirname(cfg);
  const co = json.compilerOptions;
  if (co) {
    if (typeof co.baseUrl === "string") baseUrl = path.resolve(dir, co.baseUrl);
    if (co.paths && typeof co.paths === "object" && !Array.isArray(co.paths)) {
      const merged: Record<string, string[]> = { ...paths };
      for (const [k, v] of Object.entries(co.paths)) {
        if (!Array.isArray(v)) continue;
        merged[k] = v
          .filter((t): t is string => typeof t === "string")
          .map((t) => posix(path.resolve(baseUrl ?? dir, t)));
      }
      paths = merged;
    }
  }
  return { ...(baseUrl ? { baseUrl: posix(baseUrl) } : {}), ...(paths ? { paths } : {}) };
}

/** `paths` and `baseUrl` of the package's tsconfig (following `extends`), made absolute; empty when it does not parse. */
function ownPaths(pkgAbs: string): { baseUrl?: string; paths?: Record<string, string[]> } {
  const cfg = path.join(pkgAbs, "tsconfig.json");
  if (!isFile(cfg)) return {};
  return configPaths(cfg);
}

/** Whether two alias tables map one pattern to different targets (`@/*` of two apps): one program cannot hold both. */
function aliasConflict(a: Record<string, string[]>, b: Record<string, string[]>): boolean {
  return Object.entries(b).some(([k, v]) => a[k] !== undefined && a[k].join("\0") !== v.join("\0"));
}

/**
 * The shards of scip-typescript (spec section 11). Few files: one shard, as before (the root `tsconfig.json`, or a
 * generated one), unless there is no root `tsconfig.json` and a package sets `paths` or `baseUrl`, which one program
 * for the whole repo would not read. Otherwise the files are grouped by workspace package; a package whose `tsconfig.json` extends only
 * what exists on disk is a project (shards `p1..pn`, projects as positional arguments), the rest go into generated
 * tsconfigs (`g1..gn`).
 */
export function planTypescript(c: PlanContext, shardFiles: number = DEFAULT_SHARD_FILES): Shard[] {
  const limit = Math.max(1, shardFiles);
  const pkgDirs = [...new Set(c.packages.map((p) => posix(path.normalize(p)).replace(/\/$/, "")))]
    .filter((p) => p !== "." && p !== "")
    .sort((a, b) => b.length - a.length);
  const aliases = new Map(pkgDirs.map((p) => [p, ownPaths(path.join(c.root, p))]));
  const hasRoot = fs.existsSync(path.join(c.root, "tsconfig.json"));
  const byPackage = !hasRoot && [...aliases.values()].some((a) => a.baseUrl || a.paths);
  if (c.files.length <= limit && !byPackage) {
    const out = c.out("main");
    if (hasRoot) {
      const cfg = path.join(c.root, "tsconfig.json");
      const used = projectsFor(c, cfg, c.files, "main");
      if (used.length === 0) return restShards(c, c.files, limit);
      const args =
        used.length === 1 && used[0] === cfg
          ? ["index", "--output", out]
          : ["index", ...used, "--output", out];
      const covered = coveredBy(c.root, used);
      const rest = c.files.filter((f) => !covered(f));
      return [
        { id: "main", cwd: c.root, args, files: c.files.length - rest.length },
        ...restShards(c, rest, limit),
      ];
    }
    // No root tsconfig.json: write one into CodePlumb's own folder, never into the tree.
    const file = path.join(c.tmpDir, "tsconfig.json");
    const indexed = new Set(c.files);
    const dots = c.files
      .filter((f) => dotted(f) || shadowers(f).some((s) => indexed.has(s)))
      .map((f) => posix(path.join(c.root, f)));
    const config = {
      compilerOptions: { allowJs: true, jsx: "preserve", noEmit: true, skipLibCheck: true },
      include: [`${c.root}/**/*`],
      exclude: [`${c.root}/**/node_modules`, `${c.root}/**/dist`],
      ...(dots.length > 0 ? { files: dots } : {}),
    };
    fs.mkdirSync(c.tmpDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(config));
    return [{ id: "main", cwd: c.root, args: ["index", file, "--output", out], files: c.files.length }];
  }

  const indexed = new Set(c.files);
  const byDir = new Map<string, string[]>();
  for (const f of [...c.files].sort()) {
    const dir = pkgDirs.find((p) => f.startsWith(`${p}/`)) ?? "";
    const list = byDir.get(dir) ?? [];
    list.push(f);
    byDir.set(dir, list);
  }
  const projects: Unit[] = [];
  const pieces: Unit[] = [];
  for (const [dir, files] of [...byDir].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const cfg = dir === "" ? null : path.join(c.root, dir, "tsconfig.json");
    if (cfg && isFile(cfg) && extendsResolves(cfg)) {
      projects.push({ dir, files });
    } else if (dir !== "" && files.length <= limit) {
      pieces.push({ dir, files });
    } else {
      // The files outside every package, or a package over the limit, are listed file by file in parts.
      for (let i = 0; i < files.length; i += limit) {
        pieces.push({ dir, files: files.slice(i, i + limit), explicit: true });
      }
    }
  }

  const shards: Shard[] = [];
  const uncovered: string[] = [];
  pack(projects, limit).forEach((group, i) => {
    const id = `p${i + 1}`;
    const tsconfigs = group.flatMap((u, k) => {
      const cfg = path.join(c.root, u.dir, "tsconfig.json");
      const used = projectsFor(c, cfg, u.files, `${id}-${k}`);
      const covered = coveredBy(c.root, used);
      for (const f of u.files) if (!covered(f)) uncovered.push(f);
      return used;
    });
    if (tsconfigs.length === 0) return;
    shards.push({
      id,
      cwd: c.root,
      args: ["index", ...tsconfigs, "--output", c.out(id)],
      files: count(group),
    });
  });

  const rootOwn = ownPaths(c.root);
  const fits = (group: Unit[], u: Unit): boolean => {
    const own = aliases.get(u.dir);
    return !group.some((g) => {
      const other = aliases.get(g.dir);
      return (
        aliasConflict(other?.paths ?? {}, own?.paths ?? {}) ||
        (other?.baseUrl !== undefined && own?.baseUrl !== undefined && other.baseUrl !== own.baseUrl)
      );
    });
  };
  pack(pieces, limit, fits).forEach((group, i) => {
    const id = `g${i + 1}`;
    const include: string[] = [];
    const files: string[] = [];
    const exclude = [`${c.root}/**/node_modules`, `${c.root}/**/dist`];
    let baseUrl: string | undefined;
    const paths: Record<string, string[]> = {};
    // A tsconfig's `exclude` applies to every `include` entry: a nested package in this same shard is not excluded.
    const here = new Set(group.filter((u) => !u.explicit).map((u) => u.dir));
    for (const u of group) {
      const abs = u.dir === "" ? c.root : path.join(c.root, u.dir);
      if (u.explicit) {
        // Not in `include`: TypeScript makes one regular expression of it, and thousands of paths are too large for one.
        files.push(...u.files.map((f) => posix(path.join(c.root, f))));
      } else {
        include.push(`${posix(abs)}/**/*`);
        files.push(
          ...u.files
            .filter((f) => dotted(f) || shadowers(f).some((s) => indexed.has(s)))
            .map((f) => posix(path.join(c.root, f))),
        );
        // A package nested under this folder belongs to its own shard.
        for (const p of pkgDirs)
          if (p.startsWith(`${u.dir}/`) && !here.has(p)) exclude.push(posix(path.join(c.root, p)));
      }
      if (u.dir !== "") {
        const own = aliases.get(u.dir) ?? {};
        baseUrl ??= own.baseUrl;
        for (const [k, v] of Object.entries(own.paths ?? {})) paths[k] ??= v;
      }
    }
    baseUrl ??= rootOwn.baseUrl;
    for (const [k, v] of Object.entries(rootOwn.paths ?? {})) paths[k] ??= v;
    const compilerOptions: Record<string, unknown> = {
      allowJs: true,
      jsx: "preserve",
      noEmit: true,
      skipLibCheck: true,
    };
    if (Object.keys(paths).length > 0) {
      compilerOptions.baseUrl = baseUrl ?? posix(c.root);
      compilerOptions.paths = paths;
    } else if (baseUrl) {
      compilerOptions.baseUrl = baseUrl;
    }
    const file = path.join(c.tmpDir, id, "tsconfig.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        compilerOptions,
        ...(include.length > 0 ? { include, exclude } : {}),
        ...(files.length > 0 ? { files } : {}),
      }),
    );
    shards.push({ id, cwd: c.root, args: ["index", file, "--output", c.out(id)], files: count(group) });
  });
  shards.push(...restShards(c, uncovered, limit));
  return shards;
}
