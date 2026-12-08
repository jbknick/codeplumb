import fs from "node:fs";
import path from "node:path";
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

/** Whether every `extends` of the chain from `file` is a file on disk (a bare one only through `node_modules`). */
export function extendsResolves(file: string, stack: string[] = []): boolean {
  if (stack.includes(file)) return true;
  const json = readJsonc(file) as { extends?: unknown } | null;
  if (!json) return false;
  const dir = path.dirname(file);
  const ext = json.extends;
  const specs = typeof ext === "string" ? [ext] : Array.isArray(ext) ? ext : [];
  for (const spec of specs) {
    if (typeof spec !== "string") return false;
    let parent: string | null = null;
    if (spec.startsWith(".") || path.isAbsolute(spec)) parent = configAt(path.resolve(dir, spec));
    else {
      for (let d = dir; !parent; d = path.dirname(d)) {
        parent = configAt(path.join(d, "node_modules", spec));
        if (path.dirname(d) === d) break;
      }
    }
    if (!(parent && extendsResolves(parent, [...stack, file]))) return false;
  }
  return true;
}

interface Unit {
  /** Package directory relative to the root (`""` for the files outside every package). */
  dir: string;
  files: string[];
  /** Listed file by file instead of by folder (a part of an oversize package, or the files outside every package). */
  explicit?: boolean;
}

/** Greedy sequential packing of units into groups of at most `limit` files (an oversize unit is its own group). */
function pack(units: Unit[], limit: number): Unit[][] {
  const groups: Unit[][] = [];
  let cur: Unit[] = [];
  let n = 0;
  for (const u of units) {
    if (cur.length > 0 && n + u.files.length > limit) {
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

/** `paths` and `baseUrl` of the package's own tsconfig, made absolute; empty when it does not parse. */
function ownPaths(pkgAbs: string): { baseUrl?: string; paths?: Record<string, string[]> } {
  const json = readJsonc(path.join(pkgAbs, "tsconfig.json")) as {
    compilerOptions?: Record<string, unknown>;
  } | null;
  const co = json?.compilerOptions;
  if (!co) return {};
  const baseUrl = typeof co.baseUrl === "string" ? path.resolve(pkgAbs, co.baseUrl) : undefined;
  let paths: Record<string, string[]> | undefined;
  if (co.paths && typeof co.paths === "object" && !Array.isArray(co.paths)) {
    paths = {};
    for (const [k, v] of Object.entries(co.paths)) {
      if (!Array.isArray(v)) continue;
      paths[k] = v
        .filter((t): t is string => typeof t === "string")
        .map((t) => posix(path.resolve(baseUrl ?? pkgAbs, t)));
    }
  }
  return { ...(baseUrl ? { baseUrl: posix(baseUrl) } : {}), ...(paths ? { paths } : {}) };
}

/**
 * The shards of scip-typescript (spec section 11). Few files: one shard, as before (the root `tsconfig.json`, or a
 * generated one). Otherwise the files are grouped by workspace package; a package whose `tsconfig.json` extends only
 * what exists on disk is a project (shards `p1..pn`, projects as positional arguments), the rest go into generated
 * tsconfigs (`g1..gn`).
 */
export function planTypescript(c: PlanContext, shardFiles: number = DEFAULT_SHARD_FILES): Shard[] {
  const limit = Math.max(1, shardFiles);
  if (c.files.length <= limit) {
    const out = c.out("main");
    if (fs.existsSync(path.join(c.root, "tsconfig.json"))) {
      return [{ id: "main", cwd: c.root, args: ["index", "--output", out], files: c.files.length }];
    }
    // No root tsconfig.json: write one into CodePlumb's own folder, never into the tree.
    const file = path.join(c.tmpDir, "tsconfig.json");
    const config = {
      compilerOptions: { allowJs: true, jsx: "preserve", noEmit: true, skipLibCheck: true },
      include: [`${c.root}/**/*`],
      exclude: [`${c.root}/**/node_modules`, `${c.root}/**/dist`],
    };
    fs.mkdirSync(c.tmpDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(config));
    return [{ id: "main", cwd: c.root, args: ["index", file, "--output", out], files: c.files.length }];
  }

  const pkgDirs = [...new Set(c.packages.map((p) => posix(path.normalize(p)).replace(/\/$/, "")))]
    .filter((p) => p !== "." && p !== "")
    .sort((a, b) => b.length - a.length);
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
  pack(projects, limit).forEach((group, i) => {
    const id = `p${i + 1}`;
    const tsconfigs = group.map((u) => path.join(c.root, u.dir, "tsconfig.json"));
    shards.push({
      id,
      cwd: c.root,
      args: ["index", ...tsconfigs, "--output", c.out(id)],
      files: count(group),
    });
  });

  pack(pieces, limit).forEach((group, i) => {
    const id = `g${i + 1}`;
    const include: string[] = [];
    const exclude = [`${c.root}/**/node_modules`, `${c.root}/**/dist`];
    let baseUrl: string | undefined;
    const paths: Record<string, string[]> = {};
    for (const u of group) {
      const abs = u.dir === "" ? c.root : path.join(c.root, u.dir);
      if (u.explicit) {
        include.push(...u.files.map((f) => posix(path.join(c.root, f))));
      } else {
        include.push(`${posix(abs)}/**/*`);
        // A package nested under this folder belongs to its own shard.
        for (const p of pkgDirs) if (p.startsWith(`${u.dir}/`)) exclude.push(posix(path.join(c.root, p)));
      }
      if (u.dir !== "") {
        const own = ownPaths(abs);
        baseUrl ??= own.baseUrl;
        for (const [k, v] of Object.entries(own.paths ?? {})) paths[k] ??= v;
      }
    }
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
    fs.writeFileSync(file, JSON.stringify({ compilerOptions, include, exclude }));
    shards.push({ id, cwd: c.root, args: ["index", file, "--output", c.out(id)], files: count(group) });
  });
  return shards;
}
