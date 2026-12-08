import fs from "node:fs";
import path from "node:path";
import type { PlanContext, Shard } from "./run.js";

const posix = (p: string): string => p.split(path.sep).join("/");

const slug = (dir: string): string => {
  const s = dir
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s === "" ? "root" : s;
};

/** The module folders (relative to the repo root, `"."` for the root): folders above an indexed Go file with a `go.mod`, never under `vendor/`. */
function moduleDirs(c: PlanContext): string[] {
  const dirs = new Set<string>();
  for (const f of c.files) {
    for (let d = posix(path.dirname(f)); ; d = posix(path.dirname(d))) {
      const dir = d === "" ? "." : d;
      if (!dir.split("/").includes("vendor")) dirs.add(dir);
      if (dir === "." || dir === "/") break;
    }
  }
  return [...dirs].filter((d) => fs.existsSync(path.join(c.root, d === "." ? "" : d, "go.mod"))).sort();
}

/**
 * The shards of scip-go (spec section 11): one per `go.mod` outside `vendor/`, then, for each `goos` value, one more
 * per module run with `GOOS` set. A single root module (or none found) keeps the plain `index --output <out>`.
 * Host shards come first, so the host pass wins a file that several passes index.
 */
export function planGo(c: PlanContext, goos: readonly string[] = []): Shard[] {
  const mods = moduleDirs(c);
  const single = mods.length === 0 || (mods.length === 1 && mods[0] === ".");
  const used = new Set<string>();
  const hosts = (single ? ["."] : mods).map((dir) => {
    let id = single ? "main" : slug(dir);
    for (let n = 2; used.has(id); n++) id = `${slug(dir)}-${n}`;
    used.add(id);
    return { dir, id };
  });
  const counts = new Map<string, number>();
  if (!single) {
    for (const f of c.files) {
      let own: string | undefined;
      for (const m of mods) {
        const inside = m === "." || f.startsWith(`${m}/`);
        if (inside && (own === undefined || m.length > own.length)) own = m;
      }
      if (own !== undefined) counts.set(own, (counts.get(own) ?? 0) + 1);
    }
  }
  const files = (dir: string): number => (single ? c.files.length : (counts.get(dir) ?? 0));
  const shard = (dir: string, id: string, env?: Record<string, string>): Shard => {
    const args = single ? ["index"] : ["index", "--module-root", dir];
    return {
      id,
      cwd: c.root,
      args: [...args, "--output", c.out(id)],
      ...(env ? { env } : {}),
      files: files(dir),
    };
  };
  const out = hosts.map((h) => shard(h.dir, h.id));
  for (const os of [...new Set(goos)]) {
    for (const h of hosts) out.push(shard(h.dir, `${h.id}-${slug(os)}`, { GOOS: os }));
  }
  return out;
}
