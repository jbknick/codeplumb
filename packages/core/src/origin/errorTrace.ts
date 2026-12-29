import { realpathSync } from "node:fs";
import path from "node:path";
import { pathOfFileId } from "../ids.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { Store } from "../store/index.js";
import { cleanUntrustedText } from "../text/untrusted.js";

export interface ErrorFrame {
  path: string;
  line: number;
  column: number | null;
  fn: string | null;
  lang: "js" | "python" | "go" | "rust";
}

export interface EntryPointSymbol {
  id: string;
  name: string;
  file: string;
  line: number;
  source: "stack_frame" | "failing_test";
}

export interface ErrorEntryPoints {
  frames: ErrorFrame[];
  entry_files: string[];
  entry_symbols: EntryPointSymbol[];
  failing_tests: string[];
}

const IGNORED_PATH_RE =
  /(?:^|\/)node_modules\/|^node:|^internal\/|^<anonymous>|^<native>|^<frozen |\/lib\/python\d+(?:\.\d+)?\/|\/usr\/local\/go\/src\/|\/rustc\/|\/\.cargo\/registry\//i;

// JS/TS frames:
//   at fnName (/abs/path/file.ts:12:34)
//   at fnName (file:///abs/path/file.ts:12:34)
//   at /abs/path/file.ts:12:34
//   at async fnName (src/file.ts:12:34)
const JS_PAREN_FRAME_RE =
  /^\s*at\s+(?:async\s+)?(?:([^\s(]+)\s+)?\(([^():\n]+(?::[^():\n]+)*?):(\d+)(?::(\d+))?\)/;
const JS_BARE_FRAME_RE = /^\s*at\s+(?:async\s+)?([^\s():]+(?::[^\s():]+)*?):(\d+)(?::(\d+))?\s*$/;

// Python frames:
//   File "/abs/path/mod.py", line 42, in func_name
const PY_FRAME_RE = /^\s*File\s+"([^"]+)",\s+line\s+(\d+)(?:,\s+in\s+([^\s]+))?/;

// Go frames:
//   /abs/path/file.go:42 +0x1a
//   pkg/sub/file.go:42
const GO_FRAME_RE = /^\s*([^\s:]+\.go):(\d+)(?:\s|$|\+)/;

// Rust frames:
//   at ./src/lib.rs:12:5
//   src/main.rs:99:1
const RUST_FRAME_RE = /^\s*(?:at\s+)?([^\s:]+\.rs):(\d+)(?::(\d+))?/;

function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end -= 1;
  return end === s.length ? s : s.slice(0, end);
}

function rootPrefixesOf(repoRoot?: string): string[] {
  if (!repoRoot) return [];
  const out = new Set<string>([trimTrailingSlashes(path.resolve(repoRoot).replace(/\\/g, "/"))]);
  try {
    out.add(trimTrailingSlashes(realpathSync(repoRoot).replace(/\\/g, "/")));
  } catch {
    // keep resolved path only
  }
  return [...out];
}

function normalizeFramePath(rawPath: string, rootPrefixes: readonly string[]): string | null {
  let cleaned = rawPath.trim();
  if (cleaned === "" || IGNORED_PATH_RE.test(cleaned)) return null;
  if (cleaned.startsWith("file://")) {
    cleaned = cleaned.slice("file://".length);
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // keep raw
    }
  }
  cleaned = cleaned.replace(/\\/g, "/");
  const stripPrefix = (candidate: string): string | null | undefined => {
    for (const normRoot of rootPrefixes) {
      if (candidate.startsWith(`${normRoot}/`)) return candidate.slice(normRoot.length + 1);
      if (candidate === normRoot) return null;
    }
    return undefined;
  };
  const direct = stripPrefix(cleaned);
  if (direct === null) return null;
  if (direct !== undefined) {
    cleaned = direct;
  } else if (cleaned.startsWith("/") && rootPrefixes.length > 0) {
    try {
      const real = realpathSync(cleaned).replace(/\\/g, "/");
      const resolved = stripPrefix(real);
      if (resolved === null) return null;
      if (resolved !== undefined) cleaned = resolved;
    } catch {
      // file may not exist on disk
    }
  }
  cleaned = cleaned.replace(/^\.\//, "");
  if (IGNORED_PATH_RE.test(cleaned)) return null;
  if (cleaned.startsWith("/")) return null;
  if (cleaned.includes("..")) {
    const parts = path.posix.normalize(cleaned);
    if (parts.startsWith("..") || parts.startsWith("/")) return null;
    cleaned = parts;
  }
  return cleaned;
}

/**
 * Deterministically parses JS/TS, Python, Go, and Rust stack frames from an error message or trace.
 * Ignores `node_modules`, `node:internal`, `<anonymous>`, `<native>`, and stdlib frames.
 */
export function parseErrorFrames(text: string, repoRoot?: string): ErrorFrame[] {
  const frames: ErrorFrame[] = [];
  const seen = new Set<string>();
  const lines = text.slice(0, 256 * 1024).split(/\r?\n/);
  const rootPrefixes = rootPrefixesOf(repoRoot);

  const push = (
    rawPath: string,
    lineStr: string,
    colStr: string | undefined,
    fnName: string | undefined,
    lang: ErrorFrame["lang"],
  ) => {
    const normPath = normalizeFramePath(rawPath, rootPrefixes);
    if (!normPath) return;
    const line = Number.parseInt(lineStr, 10);
    if (!Number.isFinite(line) || line <= 0) return;
    const column = colStr ? Number.parseInt(colStr, 10) : null;
    const fn = fnName ? cleanUntrustedText(fnName, 120) : null;
    const key = `${normPath}:${line}:${column ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    frames.push({ path: normPath, line, column: Number.isFinite(column) ? column : null, fn, lang });
  };

  for (const line of lines) {
    const py = PY_FRAME_RE.exec(line);
    if (py?.[1] && py[2]) {
      push(py[1], py[2], undefined, py[3], "python");
      continue;
    }
    const jsParen = JS_PAREN_FRAME_RE.exec(line);
    if (jsParen?.[2] && jsParen[3]) {
      const lang: ErrorFrame["lang"] = jsParen[2].endsWith(".rs") ? "rust" : "js";
      push(jsParen[2], jsParen[3], jsParen[4], jsParen[1], lang);
      continue;
    }
    const rust = RUST_FRAME_RE.exec(line);
    if (rust?.[1] && rust[2]) {
      push(rust[1], rust[2], rust[3], undefined, "rust");
      continue;
    }
    const go = GO_FRAME_RE.exec(line);
    if (go?.[1] && go[2]) {
      push(go[1], go[2], undefined, undefined, "go");
      continue;
    }
    const jsBare = JS_BARE_FRAME_RE.exec(line);
    if (jsBare?.[1] && jsBare[2]) {
      push(jsBare[1], jsBare[2], jsBare[3], undefined, "js");
    }
  }

  return frames;
}

/**
 * Resolves stack-trace frames and failing-test file paths into indexed files and symbols.
 */
export function resolveErrorEntryPoints(
  paths: CodePlumbPaths,
  store: Store,
  input: { error?: string; failingTests?: readonly string[] },
): ErrorEntryPoints {
  const frames = input.error ? parseErrorFrames(input.error, paths.root) : [];
  const indexedFiles = store.effectiveFiles();
  const fileByPath = new Map(indexedFiles.map((f) => [f.path.replace(/\\/g, "/"), f]));
  const symbols = store.effectiveSymbols();
  const symsByFile = new Map<string, typeof symbols>();
  for (const s of symbols) {
    const list = symsByFile.get(s.fileId) ?? [];
    list.push(s);
    symsByFile.set(s.fileId, list);
  }
  const symById = new Map(symbols.map((s) => [s.id, s]));

  const entryFileSet = new Set<string>();
  const entrySymbols: EntryPointSymbol[] = [];
  const seenSymIds = new Set<string>();

  const addSymbol = (sym: (typeof symbols)[number], filePath: string, source: EntryPointSymbol["source"]) => {
    if (seenSymIds.has(sym.id)) return;
    seenSymIds.add(sym.id);
    entrySymbols.push({
      id: sym.id,
      name: cleanUntrustedText(sym.name, 120),
      file: filePath,
      line: sym.startLine,
      source,
    });
  };

  for (const frame of frames) {
    const file = fileByPath.get(frame.path);
    if (!file) continue;
    entryFileSet.add(file.path.replace(/\\/g, "/"));
    const candidates = (symsByFile.get(file.id) ?? []).filter(
      (s) => s.startLine <= frame.line && frame.line <= s.endLine,
    );
    if (candidates.length > 0) {
      candidates.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine));
      const innermost = candidates[0];
      if (innermost) addSymbol(innermost, file.path.replace(/\\/g, "/"), "stack_frame");
    }
  }

  const failingTests: string[] = [];
  const edges = store.effectiveEdges();
  const edgesBySrc = new Map<string, typeof edges>();
  for (const e of edges) {
    const list = edgesBySrc.get(e.src) ?? [];
    list.push(e);
    edgesBySrc.set(e.src, list);
  }

  const rootPrefixes = rootPrefixesOf(paths.root);
  for (const rawTest of input.failingTests ?? []) {
    const norm =
      normalizeFramePath(rawTest, rootPrefixes) ?? rawTest.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!norm) continue;
    failingTests.push(norm);
    const file = fileByPath.get(norm);
    if (!file) continue;
    const testPath = file.path.replace(/\\/g, "/");
    entryFileSet.add(testPath);

    // Follow 1-hop outgoing edges from the test file and its symbols into production files/symbols.
    const srcs = [file.id, ...(symsByFile.get(file.id) ?? []).map((s) => s.id)];
    for (const srcId of srcs) {
      for (const edge of edgesBySrc.get(srcId) ?? []) {
        if (edge.kind === "contains") continue;
        const dstSym = symById.get(edge.dst);
        if (dstSym) {
          const dstPath = pathOfFileId(dstSym.fileId).replace(/\\/g, "/");
          entryFileSet.add(dstPath);
          addSymbol(dstSym, dstPath, "failing_test");
        } else if (edge.dst.startsWith("file:")) {
          const dstPath = pathOfFileId(edge.dst).replace(/\\/g, "/");
          if (fileByPath.has(dstPath)) entryFileSet.add(dstPath);
        }
      }
    }
  }

  return {
    frames,
    entry_files: [...entryFileSet].sort(),
    entry_symbols: entrySymbols,
    failing_tests: [...new Set(failingTests)].sort(),
  };
}
