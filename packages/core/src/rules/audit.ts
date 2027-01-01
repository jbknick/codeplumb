import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BUILTIN_EXCLUDES, matchesAny } from "../config/index.js";
import { isSensitive } from "../discover/index.js";
import { loadIgnores } from "../ignore/load.js";

/** Instruction files over this size are not read. */
export const AUDIT_MAX_FILE_BYTES = 256 * 1024;

/** An instruction file as the audit reads it: a repo-relative posix path and its text. */
export interface InstructionFile {
  path: string;
  text: string;
}

/** One rule-sized piece of an instruction file: a list item or a paragraph outside code fences. */
export interface RuleCandidate {
  /** First 12 hex of sha256(path + text), the text without an "enforced by" suffix. */
  id: string;
  path: string;
  /** 1-based line of the first line of the candidate. */
  line: number;
  text: string;
  /** The nearest heading above, or "" when there is none. */
  section: string;
  /** The id of the codeplumb rule the line says it is enforced by. */
  enforced?: string;
}

export interface StaleRef {
  ruleId: string;
  untrusted_ref: string;
  kind: "path" | "script";
}

// Applied to trimmed text only, so no whitespace quantifier is needed around it (keeps matching linear).
const ENFORCED_SUFFIX = /\(enforced by codeplumb rule `([a-z0-9-]{1,64})`\)$/;
const FENCE = /^\s*(```|~~~)/;
const IMPORT_LINE = /^\s*@(\S+)\s*$/;

const isSpace = (c: string): boolean => c.trim() === "";

/** `  - text`, `* text`, `1. text`: the indent width and the text, scanned in one pass (no regex backtracking). */
function parseListItem(line: string): { indent: number; text: string } | undefined {
  let i = 0;
  while (i < line.length && isSpace(line[i] ?? "")) i++;
  const indent = i;
  const c = line[i] ?? "";
  if (c === "-" || c === "*") i++;
  else {
    let j = i;
    while (j < line.length && (line[j] ?? "") >= "0" && (line[j] ?? "") <= "9") j++;
    if (j === i || line[j] !== ".") return undefined;
    i = j + 1;
  }
  if (i >= line.length || !isSpace(line[i] ?? "")) return undefined;
  while (i < line.length && isSpace(line[i] ?? "")) i++;
  return { indent, text: line.slice(i) };
}

/** An ATX heading (`## Title ##`): its text, or undefined when the line is no heading. */
function parseHeading(line: string): string | undefined {
  let n = 0;
  while (n < line.length && line[n] === "#") n++;
  if (n < 1 || n > 6 || n >= line.length || !isSpace(line[n] ?? "")) return undefined;
  let rest = line.slice(n).trim();
  let end = rest.length;
  while (end > 0 && rest[end - 1] === "#") end--;
  rest = rest.slice(0, end).trim();
  return rest;
}

function tracked(root: string): string[] {
  const r = spawnSync("git", ["-c", "core.quotepath=off", "ls-files", "-z", "--cached"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (r.error || r.status !== 0) return [];
  return [...new Set(r.stdout.split("\0").filter((s) => s !== ""))].sort();
}

function isInstructionPath(p: string): boolean {
  const base = path.posix.basename(p);
  return (
    base === "CLAUDE.md" ||
    base === "AGENTS.md" ||
    base === "GEMINI.md" ||
    base === "CODING_STANDARDS.md" ||
    base === "CONVENTIONS.md" ||
    p === ".github/copilot-instructions.md" ||
    p === ".windsurfrules" ||
    /^\.cursor\/rules\/[^/]+\.mdc$/.test(p) ||
    /^\.(?:agents|claude)\/skills\/.+\/SKILL\.md$/.test(p)
  );
}

function inside(rootReal: string, real: string): boolean {
  const rel = path.relative(rootReal, real);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** The text of one candidate file, or undefined when it escapes the repo, is sensitive, is too big or is no file. */
function readSafe(rootReal: string, abs: string): { real: string; text: string } | undefined {
  try {
    const real = fs.realpathSync(abs);
    if (!inside(rootReal, real)) return undefined;
    const rel = path.relative(rootReal, real).split(path.sep).join("/");
    if (isSensitive(rel) || isSensitive(path.relative(rootReal, abs).split(path.sep).join("/"))) {
      return undefined;
    }
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > AUDIT_MAX_FILE_BYTES) return undefined;
    return { real, text: fs.readFileSync(real, "utf8") };
  } catch {
    return undefined;
  }
}

/** The `@path` import lines of a file, outside code fences. */
function importLines(text: string): string[] {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const f = FENCE.exec(line);
    if (f) {
      fence = fence === undefined ? f[1] : fence === f[1] ? undefined : fence;
      continue;
    }
    if (fence !== undefined) continue;
    const m = IMPORT_LINE.exec(line);
    if (m?.[1]) out.push(m[1]);
  }
  return out;
}

/**
 * The tracked instruction files (CLAUDE.md, AGENTS.md, GEMINI.md at any depth, `.github/copilot-instructions.md`,
 * `.cursor/rules/*.mdc`, `.windsurfrules`) plus the files they import with an `@path` line, one level deep. An import
 * resolves against the importing file's directory, then the repo root; an absolute one only inside the repo. A path
 * that leaves the repo once symlinks are resolved, a sensitive file and a file over 256 KiB are left out; a file read
 * twice (by real path) is returned once. Sorted by path. Never throws.
 */
export function readInstructionFiles(root: string): InstructionFile[] {
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const out: InstructionFile[] = [];
  const add = (rel: string, abs: string): { text: string } | undefined => {
    const r = readSafe(rootReal, abs);
    if (r === undefined || seen.has(r.real)) return undefined;
    seen.add(r.real);
    out.push({ path: rel, text: r.text });
    return r;
  };
  const ignoreGlobs = loadIgnores(root).ignores.entries.map((e) => e.glob);
  const isIgnoredPath = (rel: string): boolean =>
    matchesAny(BUILTIN_EXCLUDES, rel) || (ignoreGlobs.length > 0 && matchesAny(ignoreGlobs, rel));
  const imports: { dir: string; ref: string }[] = [];
  for (const rel of tracked(root).filter((p) => isInstructionPath(p) && !isIgnoredPath(p))) {
    const r = add(rel, path.join(root, rel));
    if (r) for (const ref of importLines(r.text)) imports.push({ dir: path.posix.dirname(rel), ref });
  }
  for (const { dir, ref } of imports) {
    const candidates = path.isAbsolute(ref) ? [ref] : [path.resolve(root, dir, ref), path.resolve(root, ref)];
    for (const abs of candidates) {
      const r = readSafe(rootReal, abs);
      if (r === undefined) continue;
      const rel = path.relative(rootReal, r.real).split(path.sep).join("/");
      const lexical = path.relative(path.resolve(root), abs).split(path.sep).join("/");
      const inRoot =
        lexical !== "" && lexical !== ".." && !lexical.startsWith("../") && !path.isAbsolute(lexical);
      const chosen = inRoot ? lexical : rel;
      if (isIgnoredPath(chosen)) break;
      add(chosen, abs);
      break;
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const candidateId = (p: string, text: string): string =>
  createHash("sha256").update(`${p}${text}`).digest("hex").slice(0, 12);

/**
 * Splits an instruction file into candidates: each list item (`-`, `*`, `1.`; a deeper indented line continues it) and
 * each paragraph outside code fences. A heading is not a candidate but sets `section`; so do not an `@path` import line
 * and a leading front-matter block. A line that ends with "(enforced by codeplumb rule `<id>`)" carries `enforced`,
 * and the suffix is not part of its `text` or its id, so marking a line does not change its id. Pure.
 */
export function splitRules(file: InstructionFile): RuleCandidate[] {
  const out: RuleCandidate[] = [];
  const lines = file.text.split(/\r?\n/);
  let section = "";
  let fence: string | undefined;
  let cur: { line: number; parts: string[]; section: string; indent: number; item: boolean } | undefined;
  const flush = (): void => {
    if (cur === undefined) return;
    let text = cur.parts.join(" ").replace(/\s+/g, " ").trim();
    const m = ENFORCED_SUFFIX.exec(text);
    if (m) text = text.slice(0, m.index).trim();
    if (text !== "") {
      out.push({
        id: candidateId(file.path, text),
        path: file.path,
        line: cur.line,
        text,
        section: cur.section,
        ...(m?.[1] ? { enforced: m[1] } : {}),
      });
    }
    cur = undefined;
  };
  let i = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, k) => k > 0 && l.trim() === "---");
    if (end > 0) i = end + 1;
  }
  for (; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const f = FENCE.exec(line);
    if (f) {
      flush();
      fence = fence === undefined ? f[1] : fence === f[1] ? undefined : fence;
      continue;
    }
    if (fence !== undefined) continue;
    if (line.trim() === "") {
      flush();
      continue;
    }
    const h = parseHeading(line);
    if (h !== undefined) {
      flush();
      section = h;
      continue;
    }
    if (IMPORT_LINE.test(line)) {
      flush();
      continue;
    }
    const li = parseListItem(line);
    if (li) {
      flush();
      cur = { line: i + 1, parts: [li.text], section, indent: li.indent, item: true };
      continue;
    }
    if (cur?.item && /^\s/.test(line)) {
      cur.parts.push(line.trim());
      continue;
    }
    if (cur && !cur.item) {
      cur.parts.push(line.trim());
      continue;
    }
    flush();
    cur = { line: i + 1, parts: [line.trim()], section, indent: 0, item: false };
  }
  flush();
  return out;
}

/** Every candidate of every instruction file of the repo, in file then line order. */
export function auditCandidates(root: string): { file: InstructionFile; rules: RuleCandidate[] }[] {
  return readInstructionFiles(root).map((file) => ({ file, rules: splitRules(file) }));
}

const KNOWN_EXT = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "md",
  "mdc",
  "mdx",
  "go",
  "java",
  "py",
  "cs",
  "rs",
  "clj",
  "cljs",
  "cljc",
  "yml",
  "yaml",
  "toml",
  "sh",
  "sql",
  "css",
  "scss",
  "html",
  "kt",
  "rb",
  "php",
  "lock",
]);

/** Pnpm commands that are not scripts of package.json. */
const PNPM_BUILTIN = new Set([
  "install",
  "i",
  "add",
  "remove",
  "rm",
  "uninstall",
  "update",
  "up",
  "upgrade",
  "exec",
  "dlx",
  "create",
  "init",
  "publish",
  "pack",
  "link",
  "unlink",
  "list",
  "ls",
  "store",
  "audit",
  "outdated",
  "why",
  "rebuild",
  "prune",
  "dedupe",
  "import",
  "patch",
  "fetch",
  "env",
  "config",
  "setup",
  "root",
  "bin",
  "licenses",
  "deploy",
  "doctor",
  "approve-builds",
  "self-update",
  "run",
  "help",
  "x",
]);

function collapseSlashes(t: string): string {
  let out = "";
  for (const c of t) if (c !== "/" || !out.endsWith("/")) out += c;
  return out;
}

const GIT_REF_RE = /^(?:origin|upstream|remotes)\/|^refs\/|^HEAD(?:[~^]|$)/;
/** A branch named the conventional way (`feat/login-form`); with an extension it is a path. */
const BRANCH_RE = /^(?:feat|feature|fix|bugfix|hotfix|chore)\/[^/.]+$/;
const PLACEHOLDER_RE = /(?:^|\/)(?:NN-|XX|YYYY|your-|my-|path\/to\/|foo\/bar(?:\/|$))|\.\.\./;
const GENERATED_PREFIX_RE = /^(?:node_modules|dist|build|out|\.next|\.turbo|coverage)(?:\/|$)/;
const DOCKER_REGISTRY_RE = /^(?:ghcr\.io|docker\.io|gcr\.io|quay\.io)\//;
const LINE_SUFFIX_RE = /^\d+(?::\d+)?$/;

function refPath(token: string): string | undefined {
  if (/[\s*?{}<>$|;&()[\]\\"'=]/.test(token) || token.includes("://")) return undefined;
  if (/^[-@~#]/.test(token) || token.startsWith("/")) return undefined;
  let t = token.replace(/^\.\//, "");
  if (DOCKER_REGISTRY_RE.test(t)) return undefined;
  // Reject bare web addresses without a scheme (e.g. `docs.example.com/api`) and uppercase shorthands (`N/A`, `CI/CD`).
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|app|ai|gov|edu|co)(?:\/|$)/i.test(t))
    return undefined;
  if (/^[A-Z0-9]{1,5}\/[A-Z0-9]{1,5}$/.test(t)) return undefined;
  const colon = t.indexOf(":");
  if (colon >= 0) {
    const after = t.slice(colon + 1);
    const hash = after.indexOf("#");
    const suffix = hash >= 0 ? after.slice(0, hash) : after;
    // Reject non-numeric `:` suffixes like `node:fs` or Docker tags (`postgres:16-alpine`).
    if (!LINE_SUFFIX_RE.test(suffix)) return undefined;
  }
  const cut = t.search(/[#:]/);
  if (cut >= 0) t = t.slice(0, cut);
  let end = t.length;
  while (end > 0 && t[end - 1] === "/") end--;
  t = t.slice(0, end);
  if (t === "" || t.includes("..")) return undefined;
  // Bare extensions like `.d.ts`, `.html`, `.jsx` have no basename or slash.
  if (t.startsWith(".") && !t.includes("/")) return undefined;
  if (GIT_REF_RE.test(t) || BRANCH_RE.test(t) || PLACEHOLDER_RE.test(t)) return undefined;
  const ext = /\.([A-Za-z0-9]+)$/.exec(t)?.[1];
  if (!t.includes("/") && !(ext !== undefined && KNOWN_EXT.has(ext.toLowerCase()))) return undefined;
  return collapseSlashes(t);
}

function scriptsOf(root: string, fileDir: string): { names: Set<string>; dir: string } | undefined {
  let dir = fileDir;
  for (;;) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, dir, "package.json"), "utf8")) as {
        scripts?: Record<string, unknown>;
      };
      return { names: new Set(Object.keys(pkg.scripts ?? {})), dir };
    } catch {
      // no usable package.json here: look one level up
    }
    if (dir === "." || dir === "") return undefined;
    dir = path.posix.dirname(dir);
  }
}

/** The scripts a text runs. `bin`: the command also runs the binary of a dependency (`pnpm vitest`, `yarn run tsc`). */
function scriptTokens(text: string): { name: string; bin: boolean }[] {
  const out: { name: string; bin: boolean }[] = [];
  for (const m of text.matchAll(/\b(?:pnpm|npm run|yarn run)\s+(run\s+)?([A-Za-z0-9][A-Za-z0-9:_.-]*)/g)) {
    const word = m[2] ?? "";
    if (m[0].startsWith("pnpm") && !m[1] && PNPM_BUILTIN.has(word)) continue;
    out.push({ name: word, bin: !m[0].startsWith("npm") && !(m[0].startsWith("pnpm") && m[1]) });
  }
  return out;
}

function collectPackagesAndDirs(
  root: string,
  files: readonly string[],
): {
  knownPackages: Set<string>;
  pkgDirs: string[];
  /** The script names of every package.json of the repo. */
  scriptNames: Set<string>;
} {
  const knownPackages = new Set<string>();
  const scriptNames = new Set<string>();
  const dirSet = new Set<string>();
  for (const f of files) {
    const base = path.posix.basename(f);
    if (base === "package.json" || base === "Cargo.toml" || base === "go.mod" || base === "pyproject.toml") {
      const dir = path.posix.dirname(f);
      if (dir !== ".") dirSet.add(dir);
    }
    if (base === "package.json") {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(root, f), "utf8")) as Record<string, unknown>;
        if (typeof pkg.name === "string" && pkg.name !== "") knownPackages.add(pkg.name);
        if (pkg.scripts && typeof pkg.scripts === "object")
          for (const name of Object.keys(pkg.scripts)) scriptNames.add(name);
        for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
          const deps = pkg[field];
          if (deps && typeof deps === "object") {
            for (const name of Object.keys(deps as Record<string, unknown>)) knownPackages.add(name);
          }
        }
      } catch {
        // unreadable package.json
      }
    }
  }
  return { knownPackages, pkgDirs: [...dirSet].sort(), scriptNames };
}

function isKnownPackageRef(ref: string, knownPackages: Set<string>): boolean {
  if (knownPackages.has(ref)) return true;
  const slash = ref.indexOf("/");
  if (slash > 0) {
    const first = ref.slice(0, slash);
    if (knownPackages.has(first)) return true;
  }
  return false;
}

function gitIgnoredSet(root: string, candidates: readonly string[]): Set<string> {
  if (candidates.length === 0) return new Set();
  const r = spawnSync("git", ["-c", "core.quotepath=off", "check-ignore", "--stdin", "-z"], {
    cwd: root,
    input: `${candidates.join("\0")}\0`,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["pipe", "pipe", "ignore"],
  });
  if (r.error || (r.status !== 0 && r.status !== 1)) return new Set();
  return new Set(r.stdout.split("\0").filter((s) => s !== ""));
}

/**
 * Stale references in the candidates: a backticked token with a `/` or a known source or doc extension that is neither
 * a tracked file, an existing file or a directory (resolved against the repo root, the file's directory and its
 * ancestors, or a workspace/package directory, or naming the end of a tracked path: `demo/cell.tsx`), nor a declared package specifier, nor a gitignored/generated path; and a
 * `pnpm <x>` or `npm run <x>` whose script no package.json of the repo has (a binary in `node_modules/.bin` counts as
 * present, and so does a declared dependency of that name after `pnpm` or `yarn run`). Wildcards, URLs, scoped package
 * names, bare extensions, git refs, conventional branch names, placeholders, tokens with spaces, and a token with no
 * extension whose first folder does not exist (`tools/list`, `text/plain`) are
 * never flagged. Never throws.
 */
export function staleRefs(root: string, rules: readonly RuleCandidate[]): StaleRef[] {
  const trackedList = tracked(root);
  const files = new Set(trackedList);
  const basenames = new Set<string>();
  const dirs = new Set<string>();
  for (const f of trackedList) {
    basenames.add(path.posix.basename(f));
    for (let d = path.posix.dirname(f); d !== "." && !dirs.has(d); d = path.posix.dirname(d)) dirs.add(d);
  }
  const { knownPackages, pkgDirs, scriptNames } = collectPackagesAndDirs(root, trackedList);
  const exists = (rel: string): boolean => {
    if (files.has(rel) || dirs.has(rel)) return true;
    try {
      fs.statSync(path.join(root, rel));
      return true;
    } catch {
      return false;
    }
  };
  /** Every ending, from a folder boundary on, of the tracked files and folders: what a path written from a nested folder names. */
  const endings = new Set<string>();
  for (const p of [...files, ...dirs])
    for (let i = p.indexOf("/"); i >= 0; i = p.indexOf("/", i + 1)) endings.add(p.slice(i + 1));
  const existsAnywhere = (ref: string, fileDir: string): boolean => {
    if (exists(ref)) return true;
    if (!ref.includes("/") && basenames.has(ref)) return true;
    if (ref.includes("/") && endings.has(ref.replace(/^\.\//, "").replace(/\/$/, ""))) return true;
    let cur = fileDir;
    while (cur !== "." && cur !== "") {
      if (exists(path.posix.join(cur, ref))) return true;
      cur = path.posix.dirname(cur);
    }
    for (const pkgDir of pkgDirs) {
      if (exists(path.posix.join(pkgDir, ref))) return true;
    }
    return false;
  };
  /** The folders a path is read from: the root, the file's folder and its parents, and the packages. */
  const hasTop = (ref: string, fileDir: string): boolean => {
    const top = ref.slice(0, ref.indexOf("/"));
    if (exists(top)) return true;
    for (let cur = fileDir; cur !== "." && cur !== ""; cur = path.posix.dirname(cur))
      if (exists(path.posix.join(cur, top))) return true;
    return pkgDirs.some((d) => exists(path.posix.join(d, top)));
  };
  const out: StaleRef[] = [];
  const seen = new Set<string>();
  const push = (ruleId: string, ref: string, kind: StaleRef["kind"]): void => {
    const key = `${ruleId}\0${kind}\0${ref}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ruleId, untrusted_ref: ref.slice(0, 200), kind });
  };
  const missingByRule = new Map<string, string[]>();
  for (const r of rules) {
    const dir = path.posix.dirname(r.path);
    const list: string[] = [];
    for (const m of r.text.matchAll(/`([^`\n]+)`/g)) {
      const ref = refPath(m[1] ?? "");
      if (ref === undefined) continue;
      if (GENERATED_PREFIX_RE.test(ref)) continue;
      if (isKnownPackageRef(ref, knownPackages)) continue;
      if (existsAnywhere(ref, dir)) continue;
      // `tools/list` (a protocol method) and `text/plain` (a media type) look like folders: with no extension and no
      // closing slash, a path must at least start in a folder that is there.
      const bare = !/\.[A-Za-z0-9]+$/.test(ref) && !(m[1] ?? "").endsWith("/");
      if (bare && ref.includes("/") && !hasTop(ref, dir)) continue;
      list.push(ref);
    }
    if (list.length > 0) missingByRule.set(r.id, list);
  }
  // A path is read from the repo root or from the file's folder; an ignored folder that is not there only matches a
  // folder pattern (`.cache/`) with its slash.
  const spellings = (ref: string, dir: string): string[] =>
    [ref, path.posix.join(dir, ref)].flatMap((p) => [p, `${p}/`]);
  const ignored = gitIgnoredSet(root, [
    ...new Set(
      rules.flatMap((r) =>
        (missingByRule.get(r.id) ?? []).flatMap((ref) => spellings(ref, path.posix.dirname(r.path))),
      ),
    ),
  ]);
  for (const r of rules) {
    for (const ref of missingByRule.get(r.id) ?? []) {
      if (!spellings(ref, path.posix.dirname(r.path)).some((p) => ignored.has(p))) push(r.id, ref, "path");
    }
    const wanted = scriptTokens(r.text);
    if (wanted.length === 0) continue;
    const scripts = scriptsOf(root, path.posix.dirname(r.path));
    if (scripts === undefined) continue;
    for (const { name: s, bin } of wanted) {
      // A nested instruction file names root scripts, and a root one names scripts of a package (`-w`, `--filter`).
      if (scripts.names.has(s) || scriptNames.has(s)) continue;
      // Without an install there is no `.bin` to look in, but the dependency is declared.
      if (bin && knownPackages.has(s)) continue;
      if (fs.existsSync(path.join(root, scripts.dir, "node_modules", ".bin", s))) continue;
      if (fs.existsSync(path.join(root, "node_modules", ".bin", s))) continue;
      push(r.id, s, "script");
    }
  }
  return out;
}
