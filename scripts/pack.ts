// Release tarballs (issue #281). `packRelease` writes dist/codeplumb-<version>.tgz and its .sha256 file, byte-identical on
// every run for the same commit: entries sorted by path, fixed modes, uid/gid 0, mtime = the tagged commit's committer
// time, gzip header without mtime or file name. ustar and gzip are written with node:zlib only; no network, no npm.
// `packProtocol` writes dist/codeplumb-protocol-<version>.tgz and its .sha256 file beside it: the `@codeplumb/protocol` package
// as `npm pack` lays it out (top directory `package/`), by the same writer, for any consumer that pins the protocol by
// URL and checksum. `packPlugin` writes dist/codeplumb-plugin-<version>.zip and its .sha256 file: the plugin alone (top
// directory `codeplumb/`, no package.json or lockfile) for a marketplace `archive` source pinned by sha256, written with
// node:zlib only and byte-identical on every run as well. `packNpm` writes dist/codeplumb-npm-<version>.tgz and its
// .sha256 file: the `codeplumb` npm package (top directory `package/`), which `npm publish` takes as it is.
// `pnpm release:pack` runs all four for the current version; scripts/version.ts calls them from `release()`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";

/**
 * Entries of plugin/ that ship, placed directly under the top directory (codeplumb/bin/codeplumb, codeplumb/dist/cli.js).
 * One that does not exist is skipped, so `deps` ships only once plugin/deps is there.
 */
const PLUGIN_ENTRIES = [
  "bin",
  "dist",
  "deps",
  "agents",
  "skills",
  "hooks",
  "rules",
  ".claude-plugin",
  ".mcp.json",
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "gemini-extension.json",
];
const TOP = "codeplumb";
/** The shell entry point of the plugin, the one file of plugin/ packed with mode 0755. */
const EXECUTABLE = "/bin/codeplumb";
const SKIPPED = new Set(["node_modules", ".DS_Store"]);

export interface PackResult {
  /** Path of the archive written under dist/: a .tgz, or the .zip of packPlugin. */
  tarball: string;
  sha256File: string;
  sha256: string;
}

interface Entry {
  path: string; // archive path; a directory ends in "/"
  data: Buffer | null; // null for a directory
  mode: number;
}

function walk(dir: string, rel: string, out: Entry[]): void {
  for (const name of readdirSync(dir)) {
    if (SKIPPED.has(name)) continue;
    const abs = join(dir, name);
    const path = `${rel}/${name}`;
    const st = lstatSync(abs);
    if (st.isDirectory()) {
      out.push({ path: `${path}/`, data: null, mode: 0o755 });
      walk(abs, path, out);
    } else if (st.isFile()) {
      out.push({ path, data: readFileSync(abs), mode: path === `${top(path)}${EXECUTABLE}` ? 0o755 : 0o644 });
    } else {
      throw new Error(`${abs}: only files and directories can be packed`);
    }
  }
}

const top = (path: string): string => path.slice(0, path.indexOf("/"));

const byPath = (a: Entry, b: Entry): number => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));

/** The plugin's entries: PLUGIN_ENTRIES and LICENSE under the top directory `dir`, unsorted. Needs plugin/dist built. */
function pluginEntries(root: string, dir: string = TOP): Entry[] {
  const plugin = join(root, "plugin");
  if (!existsSync(join(plugin, "dist"))) throw new Error("plugin/dist is missing: run pnpm build");
  const entries: Entry[] = [{ path: `${dir}/`, data: null, mode: 0o755 }];
  for (const name of PLUGIN_ENTRIES) {
    const abs = join(plugin, name);
    if (!existsSync(abs)) continue;
    const path = `${dir}/${name}`;
    if (lstatSync(abs).isDirectory()) {
      entries.push({ path: `${path}/`, data: null, mode: 0o755 });
      walk(abs, path, entries);
    } else {
      entries.push({ path, data: readFileSync(abs), mode: 0o644 });
    }
  }
  entries.push({ path: `${dir}/LICENSE`, data: readFileSync(join(root, "LICENSE")), mode: 0o644 });
  return entries;
}

/** Every entry of the CLI tarball, sorted by path (byte order): the plugin plus release-deps' manifest and lockfile. */
function collect(root: string, version: string): Entry[] {
  const entries = pluginEntries(root);
  const deps = join(root, "scripts", "release-deps");
  const manifest = JSON.parse(readFileSync(join(deps, "package.json"), "utf8")) as Record<string, unknown>;
  const { name, ...rest } = manifest;
  const packageJson = `${JSON.stringify({ name, version, ...rest }, null, 2)}\n`;
  entries.push({ path: `${TOP}/package.json`, data: Buffer.from(packageJson), mode: 0o644 });
  entries.push({
    path: `${TOP}/package-lock.json`,
    data: readFileSync(join(deps, "package-lock.json")),
    mode: 0o644,
  });
  return entries.sort(byPath);
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function header(entry: Entry, mtime: number): Buffer {
  const isDir = entry.data === null;
  let name = entry.path;
  let prefix = "";
  if (Buffer.byteLength(name) > 100) {
    // ustar splits a long path at a "/" into prefix (155) and name (100)
    const trimmed = isDir ? name.slice(0, -1) : name;
    const at = trimmed.lastIndexOf("/", trimmed.length - 1);
    prefix = trimmed.slice(0, at);
    name = trimmed.slice(at + 1) + (isDir ? "/" : "");
    if (at < 1 || Buffer.byteLength(prefix) > 155 || Buffer.byteLength(name) > 100)
      throw new Error(`${entry.path}: path too long for a ustar archive`);
  }
  const block = Buffer.alloc(512);
  block.write(name, 0, "utf8");
  block.write(octal(entry.mode, 8), 100, "ascii");
  block.write(octal(0, 8), 108, "ascii");
  block.write(octal(0, 8), 116, "ascii");
  block.write(octal(entry.data?.length ?? 0, 12), 124, "ascii");
  block.write(octal(mtime, 12), 136, "ascii");
  block.write("        ", 148, "ascii"); // checksum counts these eight bytes as spaces
  block.write(isDir ? "5" : "0", 156, "ascii");
  block.write("ustar\0", 257, "ascii");
  block.write("00", 263, "ascii");
  block.write(prefix, 345, "utf8");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return block;
}

function ustar(entries: Entry[], mtime: number): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(header(entry, mtime));
    if (entry.data && entry.data.length > 0) {
      parts.push(entry.data);
      const pad = (512 - (entry.data.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad));
    }
  }
  parts.push(Buffer.alloc(1024)); // end of archive
  return Buffer.concat(parts);
}

/** Committer time (seconds) of the tag v<version> when it exists, else of HEAD. */
function commitTime(root: string, version: string): number {
  const git = (ref: string) =>
    execFileSync("git", ["log", "-1", "--format=%ct", ref], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  let out: string;
  try {
    out = git(`v${version}^{commit}`);
  } catch {
    out = git("HEAD");
  }
  const time = Number(out);
  if (!Number.isInteger(time) || time < 0) throw new Error(`cannot read the commit time (got "${out}")`);
  return time;
}

function finish(root: string, entries: Entry[], mtime: number, name: string): PackResult {
  return write(root, gzipSync(ustar(entries, mtime), { level: 9 }), name); // node:zlib writes mtime 0 and no file name
}

/** Write dist/<name> and dist/<name>.sha256 (`<sha256>  <name>`). */
function write(root: string, archive: Buffer, name: string): PackResult {
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const outDir = join(root, "dist");
  mkdirSync(outDir, { recursive: true });
  const tarball = join(outDir, name);
  const sha256File = `${tarball}.sha256`;
  writeFileSync(tarball, archive);
  writeFileSync(sha256File, `${sha256}  ${name}\n`);
  return { tarball, sha256File, sha256 };
}

/** Build dist/codeplumb-<version>.tgz and dist/codeplumb-<version>.tgz.sha256 from `root`. Needs plugin/dist built. */
export function packRelease(root: string, version: string): PackResult {
  const entries = collect(root, version);
  return finish(root, entries, commitTime(root, version), `codeplumb-${version}.tgz`);
}

const PROTOCOL = "packages/protocol";
const PROTOCOL_TOP = "package";
/** Fields of packages/protocol/package.json that the tarball keeps, in this order (no scripts, no devDependencies). */
const PROTOCOL_FIELDS = ["name", "version", "type", "main", "types", "exports", "dependencies", "files"];

/** Every file under `dir` (relative paths with "/"), skipping SKIPPED names. */
function files(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(dir, rel))) {
    if (SKIPPED.has(name)) continue;
    const path = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(dir, path));
    if (st.isDirectory()) out.push(...files(dir, path));
    else if (st.isFile()) out.push(path);
    else throw new Error(`${join(dir, path)}: only files and directories can be packed`);
  }
  return out;
}

/** Files of packages/protocol/dist that ship: no test output, no source maps, no tsbuildinfo. */
const shipsFromDist = (file: string): boolean =>
  !/\.test\./.test(file) && !/\.map$|\.tsbuildinfo$/.test(file);

/**
 * Compile packages/protocol with packages/protocol/tsconfig.build.json (no tests) into `outDir`, which is empty, and
 * return it. Nothing left in packages/protocol/dist by an earlier `tsc -b` is read. Needs the repository's typescript.
 */
export function buildProtocol(root: string, outDir: string): string {
  const config = join(root, PROTOCOL, "tsconfig.build.json");
  if (!existsSync(config)) throw new Error(`${PROTOCOL}/tsconfig.build.json is missing`);
  const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin/tsc");
  try {
    execFileSync(
      process.execPath,
      [tsc, "-p", config, "--composite", "false", "--incremental", "false", "--outDir", outDir],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (e) {
    const out = e as { stdout?: string; stderr?: string };
    throw new Error(`compiling ${PROTOCOL} failed:\n${out.stdout ?? ""}${out.stderr ?? ""}`);
  }
  return outDir;
}

function protocolEntries(root: string, version: string, dist: string): Entry[] {
  const pkgDir = join(root, PROTOCOL);
  if (!existsSync(dist)) throw new Error(`${PROTOCOL}: the build produced no output directory`);
  const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const field of PROTOCOL_FIELDS) if (field in manifest) kept[field] = manifest[field];
  kept.version = version;
  const entries: Entry[] = [
    { path: `${PROTOCOL_TOP}/LICENSE`, data: readFileSync(join(root, "LICENSE")), mode: 0o644 },
    {
      path: `${PROTOCOL_TOP}/package.json`,
      data: Buffer.from(`${JSON.stringify(kept, null, 2)}\n`),
      mode: 0o644,
    },
  ];
  for (const file of files(dist).filter(shipsFromDist))
    entries.push({ path: `${PROTOCOL_TOP}/dist/${file}`, data: readFileSync(join(dist, file)), mode: 0o644 });
  const examples = join(pkgDir, "examples");
  if (existsSync(examples))
    for (const file of files(examples))
      entries.push({
        path: `${PROTOCOL_TOP}/examples/${file}`,
        data: readFileSync(join(examples, file)),
        mode: 0o644,
      });
  return entries.sort(byPath);
}

/**
 * Build dist/codeplumb-protocol-<version>.tgz and its .sha256 file from packages/protocol, compiled fresh from its
 * tsconfig.build.json into an empty directory (`build` is replaceable for tests): package.json (with
 * `version` set), LICENSE, the non-test files of dist/ and the example payloads, files only, mtime as for the CLI tarball.
 */
export function packProtocol(
  root: string,
  version: string,
  build: (root: string, outDir: string) => string = buildProtocol,
): PackResult {
  const scratch = mkdtempSync(join(tmpdir(), "codeplumb-protocol-build-"));
  try {
    const entries = protocolEntries(root, version, build(root, join(scratch, "dist")));
    return finish(root, entries, commitTime(root, version), `codeplumb-protocol-${version}.tgz`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** MS-DOS date and time (UTC fields, 2-second resolution) of `seconds` since the epoch, clamped to 1980..2107. */
function dosTime(seconds: number): { time: number; date: number } {
  const d = new Date(seconds * 1000);
  const year = d.getUTCFullYear();
  if (year < 1980) return { time: 0, date: (1 << 5) | 1 };
  if (year > 2107) return { time: (23 << 11) | (59 << 5) | 29, date: (127 << 9) | (12 << 5) | 31 };
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

/**
 * A zip of `entries` in the given order: deflate (stored for directories and empty files), no data descriptors, no
 * extra fields, no comment, version made by Unix with the Unix mode in the external attributes. No zip64: every size
 * and offset must fit in 32 bits.
 */
function zip(entries: Entry[], mtime: number): Buffer {
  if (entries.length > 0xffff) throw new Error("too many entries for a zip without zip64");
  const { time, date } = dosTime(mtime);
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8");
    const isDir = entry.data === null;
    const data = entry.data ?? Buffer.alloc(0);
    const stored = data.length === 0;
    const body = stored ? data : deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const flags = name.length === entry.path.length ? 0 : 0x0800; // bit 11: the name is UTF-8 (not plain ASCII)
    const method = stored ? 0 : 8;
    const unixMode = (isDir ? 0o040000 : 0o100000) | entry.mode;
    if (offset + 30 + name.length + body.length > 0xffffffff)
      throw new Error("the zip is too large without zip64");

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed: 2.0
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    // extra field length (28) stays 0
    locals.push(local, name, body);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix, 2.0
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    // extra length (30), comment length (32), disk number (34) and internal attributes (36) stay 0
    cd.writeUInt32LE(((unixMode << 16) | (isDir ? 0x10 : 0)) >>> 0, 38); // 0x10: the MS-DOS directory bit
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + body.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

/**
 * Build dist/codeplumb-plugin-<version>.zip and its .sha256 file from `root`: top directory `codeplumb/` with the
 * plugin entries and LICENSE, sorted by path, all at the version's commit time. Unlike the CLI tarball it has no
 * package.json or package-lock.json, which would make Claude Code install dependencies. Needs plugin/dist built.
 */
export function packPlugin(root: string, version: string): PackResult {
  const entries = pluginEntries(root).sort(byPath);
  return write(root, zip(entries, commitTime(root, version)), `codeplumb-plugin-${version}.zip`);
}

const NPM_TOP = "package";

/**
 * The npm package's manifest: scripts/npm/package.json with `version` set. It has no dependencies: like an installed
 * plugin, the package installs the native sets from deps/<set>/ into the data dir on first use (spec section 4,
 * "deps/"), where their own package.json is the npm project root and its `allowScripts` lets their install scripts run.
 */
export function npmManifest(root: string, version: string): Record<string, unknown> {
  const { name, ...rest } = JSON.parse(
    readFileSync(join(root, "scripts", "npm", "package.json"), "utf8"),
  ) as Record<string, unknown>;
  return { name, version, ...rest };
}

/**
 * Build dist/codeplumb-npm-<version>.tgz and its .sha256 file: the `codeplumb` npm package, top directory `package/`,
 * holding the plugin entries, LICENSE, README.md, bin/codeplumb.js (scripts/npm/codeplumb.js, mode 0755) and the
 * manifest of `npmManifest`; no lockfile, sorted by path, at the version's commit time. Needs plugin/dist built.
 */
export function packNpm(root: string, version: string): PackResult {
  const entries = pluginEntries(root, NPM_TOP);
  const add = (path: string, data: Buffer, mode = 0o644) =>
    entries.push({ path: `${NPM_TOP}/${path}`, data, mode });
  add("bin/codeplumb.js", readFileSync(join(root, "scripts", "npm", "codeplumb.js")), 0o755);
  add("package.json", Buffer.from(`${JSON.stringify(npmManifest(root, version), null, 2)}\n`));
  if (existsSync(join(root, "README.md"))) add("README.md", readFileSync(join(root, "README.md")));
  if (!entries.some((e) => e.path === `${NPM_TOP}/bin/`))
    entries.push({ path: `${NPM_TOP}/bin/`, data: null, mode: 0o755 });
  return finish(root, entries.sort(byPath), commitTime(root, version), `codeplumb-npm-${version}.tgz`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const root = process.cwd();
    const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string })
      .version;
    const results = [
      packRelease(root, version),
      packProtocol(root, version),
      packPlugin(root, version),
      packNpm(root, version),
    ];
    for (const { tarball, sha256File, sha256 } of results)
      console.log(`${tarball}\n${sha256File}\nsha256 ${sha256}`);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
