import fs from "node:fs";
import path from "node:path";
import type { PlanContext, Shard } from "./run.js";

const posix = (p: string): string => p.split(path.sep).join("/");
const dirOf = (p: string): string => {
  const d = posix(path.dirname(p));
  return d === "" ? "." : d;
};
const join = (dir: string, name: string): string => (dir === "." ? name : `${dir}/${name}`);

const slug = (p: string): string => {
  const s = p
    .toLowerCase()
    .replace(/\.(slnx?|csproj)$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s === "" ? "root" : s;
};

/** The project files a solution lists, as repo-relative posix paths (`.slnx`: `<Project Path=...>`; `.sln`: `Project(...) = "n", "p.csproj", "{guid}"`). */
function listed(root: string, sln: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, sln), "utf8");
  } catch {
    return [];
  }
  const raw: string[] = [];
  if (sln.endsWith(".slnx")) {
    for (const m of text.matchAll(/<Project\b[^>]*?\bPath\s*=\s*"([^"]+)"/g)) raw.push(m[1] ?? "");
  } else {
    for (const m of text.matchAll(/^\s*Project\("[^"]*"\)\s*=\s*"[^"]*"\s*,\s*"([^"]+)"/gm))
      raw.push(m[1] ?? "");
  }
  const base = dirOf(sln);
  return raw
    .map((p) => p.replace(/\\/g, "/"))
    .filter((p) => p.endsWith(".csproj"))
    .map((p) => path.posix.normalize(join(base, p)));
}

/**
 * The shards of scip-dotnet (spec section 11): one per `.sln` or `.slnx` above an indexed `.cs` file, and one per
 * `.csproj` that no such solution lists. One solution at the repo root, or no solution and no project, keeps the
 * plain `index --output <out>`; so does a lone project at the repo root. A lone project elsewhere gets
 * `index <path>.csproj --output <out>` with an id derived from its path.
 */
export function planCsharp(c: PlanContext): Shard[] {
  const dirs = new Set<string>();
  for (const f of c.files) {
    for (let d = dirOf(f); ; d = dirOf(d)) {
      dirs.add(d);
      if (d === ".") break;
    }
  }
  const slns: string[] = [];
  const projects: string[] = [];
  for (const d of [...dirs].sort()) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(c.root, d === "." ? "" : d)).sort();
    } catch {
      continue;
    }
    for (const n of names) {
      if (/\.slnx?$/.test(n)) slns.push(join(d, n));
      else if (n.endsWith(".csproj")) projects.push(join(d, n));
    }
  }
  const covered = new Set<string>();
  const solutions = slns.map((sln) => {
    const ps = listed(c.root, sln);
    for (const p of ps) covered.add(p);
    return { path: sln, projects: ps };
  });
  const targets = [
    ...solutions,
    ...projects.filter((p) => !covered.has(p)).map((p) => ({ path: p, projects: [p] })),
  ];
  const plain = (): Shard[] => [
    { id: "main", cwd: c.root, args: ["index", "--output", c.out("main")], files: c.files.length },
  ];
  if (targets.length === 0 || (targets.length === 1 && dirOf(targets[0]?.path ?? "") === ".")) return plain();

  // A file belongs to the nearest project folder above it; a shard counts the files of its projects.
  const owner = (f: string): string | undefined => {
    let best: string | undefined;
    for (const p of projects) {
      const pd = dirOf(p);
      if ((pd === "." || f.startsWith(`${pd}/`)) && (best === undefined || pd.length > dirOf(best).length))
        best = p;
    }
    return best;
  };
  const perProject = new Map<string, number>();
  for (const f of c.files) {
    const o = owner(f);
    if (o !== undefined) perProject.set(o, (perProject.get(o) ?? 0) + 1);
  }
  const used = new Set<string>();
  return targets.map((t) => {
    let id = slug(t.path);
    for (let n = 2; used.has(id); n++) id = `${slug(t.path)}-${n}`;
    used.add(id);
    const files = [...new Set(t.projects)].reduce((sum, p) => sum + (perProject.get(p) ?? 0), 0);
    return { id, cwd: c.root, args: ["index", t.path, "--output", c.out(id)], files };
  });
}
