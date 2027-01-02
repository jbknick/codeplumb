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
 * Why the go tool cannot load the module in `dir`: its module path holds a character Go allows in none, as in the
 * `go.mod` of a project template (`module {{name}}/api`). Undefined when it can.
 */
function templateModule(root: string, dir: string): string | undefined {
  const file = dir === "." ? "go.mod" : `${dir}/go.mod`;
  try {
    const name = /^module[ \t]+(.+?)[ \t]*(?:\/\/.*)?$/m.exec(
      fs.readFileSync(path.join(root, file), "utf8"),
    )?.[1];
    if (name === undefined || /^["`]?[A-Za-z0-9\-._~/]+["`]?$/.test(name)) return undefined;
    return `${file} is a template: its module path is not a Go module path`;
  } catch {
    return undefined;
  }
}

/** The operating systems and architectures the go tool knows (`go tool dist list`), for file names and build lines. */
const KNOWN_OS = new Set([
  "aix",
  "android",
  "darwin",
  "dragonfly",
  "freebsd",
  "hurd",
  "illumos",
  "ios",
  "js",
  "linux",
  "nacl",
  "netbsd",
  "openbsd",
  "plan9",
  "solaris",
  "wasip1",
  "windows",
  "zos",
]);
const UNIX_OS = new Set([
  "aix",
  "android",
  "darwin",
  "dragonfly",
  "freebsd",
  "hurd",
  "illumos",
  "ios",
  "linux",
  "netbsd",
  "openbsd",
  "solaris",
]);
const KNOWN_ARCH = new Set([
  "386",
  "amd64",
  "amd64p32",
  "arm",
  "armbe",
  "arm64",
  "arm64be",
  "loong64",
  "mips",
  "mipsle",
  "mips64",
  "mips64le",
  "mips64p32",
  "mips64p32le",
  "ppc",
  "ppc64",
  "ppc64le",
  "riscv",
  "riscv64",
  "s390",
  "s390x",
  "sparc",
  "sparc64",
  "wasm",
]);

/** The build target of a pass: the operating system, the architecture and the extra build tags. */
export interface GoTarget {
  goos: string;
  goarch: string;
  tags?: ReadonlySet<string>;
  /** True when this is the machine CodePlumb runs on (cgo is on only there). */
  host?: boolean;
}

/** The machine CodePlumb runs on, as a go build target. */
export function hostTarget(): GoTarget {
  const os: Record<string, string> = { win32: "windows", sunos: "solaris" };
  const arch: Record<string, string> = { x64: "amd64", ia32: "386", ppc64: "ppc64le" };
  return {
    goos: os[process.platform] ?? process.platform,
    goarch: arch[process.arch] ?? process.arch,
    host: true,
  };
}

/** A build constraint as a tree: a tag, its negation, or two constraints joined. */
type Constraint =
  | { tag: string }
  | { not: Constraint }
  | { and: [Constraint, Constraint] }
  | { or: [Constraint, Constraint] };

/** The `//go:build` expression as a tree, or undefined when it does not parse. */
function parseBuildExpr(text: string): Constraint | undefined {
  const tokens = text.match(/\|\||&&|!|\(|\)|[\w.]+|\S/g) ?? [];
  let i = 0;
  const atom = (): Constraint | undefined => {
    const t = tokens[i++];
    if (t === "!") {
      const inner = atom();
      return inner && { not: inner };
    }
    if (t === "(") {
      const inner = or();
      return tokens[i++] === ")" ? inner : undefined;
    }
    return t !== undefined && /^[\w.]+$/.test(t) ? { tag: t } : undefined;
  };
  const and = (): Constraint | undefined => {
    let left = atom();
    while (left && tokens[i] === "&&") {
      i++;
      const right = atom();
      left = right && { and: [left, right] };
    }
    return left;
  };
  const or = (): Constraint | undefined => {
    let left = and();
    while (left && tokens[i] === "||") {
      i++;
      const right = and();
      left = right && { or: [left, right] };
    }
    return left;
  };
  const out = or();
  return i === tokens.length ? out : undefined;
}

/** The constraint of the old `// +build` lines: spaces are or, commas and, `!` negates, several lines and. */
function parsePlusBuild(lines: readonly string[]): Constraint | undefined {
  let all: Constraint | undefined;
  for (const line of lines) {
    let any: Constraint | undefined;
    for (const option of line.trim().split(/\s+/).filter(Boolean)) {
      let each: Constraint | undefined;
      for (const term of option.split(",")) {
        const neg = term.startsWith("!");
        const name = neg ? term.slice(1) : term;
        if (!/^[\w.]+$/.test(name)) return undefined;
        const t: Constraint = neg ? { not: { tag: name } } : { tag: name };
        each = each ? { and: [each, t] } : t;
      }
      if (each) any = any ? { or: [any, each] } : each;
    }
    if (any) all = all ? { and: [all, any] } : any;
  }
  return all;
}

/** The constraint of a Go file: its file name suffix (`_windows`, `_linux_arm64`) and its build line, joined. */
export function goConstraint(file: string, text: string): Constraint | undefined {
  let name = path.posix.basename(file).replace(/\.go$/, "");
  if (name.endsWith("_test")) name = name.slice(0, -"_test".length);
  const parts = name.split("_");
  let byName: Constraint | undefined;
  const last = parts.at(-1) ?? "";
  const prev = parts.at(-2) ?? "";
  if (parts.length >= 3 && KNOWN_OS.has(prev) && KNOWN_ARCH.has(last))
    byName = { and: [{ tag: prev }, { tag: last }] };
  else if (parts.length >= 2 && (KNOWN_OS.has(last) || KNOWN_ARCH.has(last))) byName = { tag: last };
  let byLine: Constraint | undefined;
  const plus: string[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t.startsWith("package ")) break;
    const m = /^\/\/go:build\s+(.*)$/.exec(t);
    if (m) {
      byLine = parseBuildExpr(m[1] ?? "");
      break;
    }
    const p = /^\/\/\s*\+build\s+(.*)$/.exec(t);
    if (p) plus.push(p[1] ?? "");
  }
  byLine ??= plus.length > 0 ? parsePlusBuild(plus) : undefined;
  if (byName && byLine) return { and: [byName, byLine] };
  return byName ?? byLine;
}

/** Whether a build target satisfies a constraint, as the go tool decides it. */
export function satisfies(c: Constraint, t: GoTarget): boolean {
  if ("not" in c) return !satisfies(c.not, t);
  if ("and" in c) return satisfies(c.and[0], t) && satisfies(c.and[1], t);
  if ("or" in c) return satisfies(c.or[0], t) || satisfies(c.or[1], t);
  const tag = c.tag;
  if (tag === t.goos || tag === t.goarch) return true;
  if (tag === "unix") return UNIX_OS.has(t.goos);
  if (tag === "linux" && t.goos === "android") return true;
  if (tag === "solaris" && t.goos === "illumos") return true;
  if (tag === "darwin" && t.goos === "ios") return true;
  if (tag === "cgo") return t.host === true;
  if (tag === "gc" || /^go1\.\d+$/.test(tag)) return true;
  return t.tags?.has(tag) ?? false;
}

/**
 * The tags a constraint names without negation that are no operating system, architecture or toolchain tag, and not
 * `ignore`.
 */
function customTags(c: Constraint, into = new Set<string>(), positive = true): Set<string> {
  if ("not" in c) customTags(c.not, into, !positive);
  else if ("and" in c || "or" in c) {
    const [a, b] = "and" in c ? c.and : c.or;
    customTags(a, into, positive);
    customTags(b, into, positive);
  } else if (
    positive &&
    !KNOWN_OS.has(c.tag) &&
    !KNOWN_ARCH.has(c.tag) &&
    !["unix", "cgo", "gc", "gccgo", "ignore"].includes(c.tag) &&
    !/^go1\.\d+$/.test(c.tag)
  )
    into.add(c.tag);
  return into;
}

/** The operating systems tried, in order, for a file the host build excludes. */
const AUTO_OS = ["linux", "windows", "darwin"];

/**
 * The shards of scip-go (spec section 11): one per `go.mod` outside `vendor/`, then, for each `goos` value, one more
 * per module run with `GOOS` set. A single root module (or none found) keeps the plain `index --output <out>`.
 * Then, for the files the host build excludes (a `//go:build` line or a `_<goos>` name), one pass per module and
 * operating system (`linux`, `windows`, `darwin`), or with their build tags, over only the packages that hold them.
 * Host shards come first, so the host pass wins a file that several passes index.
 */
export function planGo(c: PlanContext, goos: readonly string[] = [], host: GoTarget = hostTarget()): Shard[] {
  const mods = moduleDirs(c);
  const single = mods.length === 0 || (mods.length === 1 && mods[0] === ".");
  const used = new Set<string>();
  const hosts = (single ? ["."] : mods).map((dir) => {
    let id = single ? "main" : slug(dir);
    for (let n = 2; used.has(id); n++) id = `${slug(dir)}-${n}`;
    used.add(id);
    return { dir, id, skip: templateModule(c.root, dir) };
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
  const shard = (dir: string, id: string, env?: Record<string, string>, skip?: string): Shard => {
    const args = single ? ["index"] : ["index", "--module-root", dir];
    return {
      id,
      cwd: c.root,
      args: [...args, "--output", c.out(id)],
      ...(env ? { env } : {}),
      files: files(dir),
      ...(skip === undefined ? {} : { skip }),
    };
  };
  const out = hosts.map((h) => shard(h.dir, h.id, undefined, h.skip));
  for (const os of [...new Set(goos)]) {
    for (const h of hosts)
      if (h.skip === undefined) out.push(shard(h.dir, `${h.id}-${slug(os)}`, { GOOS: os }));
  }
  // The files the host build and the configured passes exclude, grouped by module and by the pass that builds them.
  const configured = [...new Set(goos)].map((os) => ({ goos: os, goarch: host.goarch }));
  const groups = new Map<
    string,
    { dir: string; id: string; env: Record<string, string>; pkgs: Set<string>; tags: Set<string> }
  >();
  for (const f of c.files) {
    let text: string;
    try {
      const fd = fs.openSync(path.join(c.root, f), "r");
      try {
        const buf = Buffer.alloc(4096);
        text = buf.toString("utf8", 0, fs.readSync(fd, buf, 0, buf.length, 0));
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      continue;
    }
    const constraint = goConstraint(f, text);
    if (!constraint || satisfies(constraint, host) || configured.some((t) => satisfies(constraint, t)))
      continue;
    const h = hosts.reduce<(typeof hosts)[number] | undefined>(
      (best, m) =>
        (m.dir === "." || f.startsWith(`${m.dir}/`)) && (!best || m.dir.length > best.dir.length) ? m : best,
      undefined,
    );
    if (!h || h.skip !== undefined) continue;
    let key: string | undefined;
    let env: Record<string, string> = {};
    for (const os of AUTO_OS) {
      const arch = [host.goarch, "amd64"].find((a) => satisfies(constraint, { goos: os, goarch: a }));
      if (arch) {
        key = arch === host.goarch ? os : `${os}-${arch}`;
        env = arch === host.goarch ? { GOOS: os } : { GOOS: os, GOARCH: arch };
        break;
      }
    }
    const tags = key ? new Set<string>() : customTags(constraint);
    if (!key && tags.size > 0 && satisfies(constraint, { ...host, tags })) key = "tags";
    if (!key) continue;
    const id = `${h.id}-${key}`;
    const g = groups.get(id) ?? { dir: h.dir, id, env, pkgs: new Set<string>(), tags: new Set<string>() };
    for (const t of tags) g.tags.add(t);
    const rel = posix(path.relative(h.dir === "." ? "." : h.dir, path.dirname(f)));
    g.pkgs.add(rel === "" ? "." : `./${rel}`);
    groups.set(id, g);
  }
  const taken = new Set(out.map((s) => s.id));
  for (const g of [...groups.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    let id = g.id;
    for (let n = 2; taken.has(id); n++) id = `${g.id}-${n}`;
    taken.add(id);
    const env =
      g.tags.size > 0
        ? {
            GOFLAGS: [process.env.GOFLAGS, `-tags=${[...g.tags].sort().join(",")}`].filter(Boolean).join(" "),
          }
        : g.env;
    const pkgs = [...g.pkgs].sort();
    const base = single ? ["index"] : ["index", "--module-root", g.dir];
    const inPkgs = c.files.filter((f) => {
      const rel = posix(path.relative(g.dir === "." ? "." : g.dir, path.dirname(f)));
      return g.pkgs.has(rel === "" ? "." : `./${rel}`) && (g.dir === "." || f.startsWith(`${g.dir}/`));
    }).length;
    out.push({ id, cwd: c.root, args: [...base, "--output", c.out(id), ...pkgs], env, files: inPkgs });
  }
  return out;
}
