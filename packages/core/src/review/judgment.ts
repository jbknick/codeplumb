import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isSensitive } from "../discover/index.js";
import { rulesMatching } from "../rules/forbid.js";
import type { JudgmentRule } from "../rules/schema.js";
import { cleanUntrustedText } from "../text/untrusted.js";

/*
 * The rule review (spec section 14): a Stop that finds judgment rules for the files the turn changed asks the agent to
 * have the diff reviewed against them. This file is the host side: it builds the diff, stores a review under an id the
 * review tools take, and remembers which diffs were accepted. No model is called here.
 */

/** The review ids are the first 16 hex of the diff hash; anything else is refused before a path is built. */
const REVIEW_ID = /^[0-9a-f]{16}$/;
export const isReviewId = (s: unknown): s is string => typeof s === "string" && REVIEW_ID.test(s);

/** Longest diff handed to a reviewer, in characters. */
export const MAX_REVIEW_DIFF_CHARS = 16 * 1024;
/** Files over this size, and binary files, are left out of a review. */
export const MAX_REVIEW_FILE_BYTES = 1024 * 1024;
/** Reviews kept in the folder (the newest by modification time). */
export const MAX_STORED_REVIEWS = 50;
/** Accepted diff hashes kept in `index.json`. */
export const MAX_ACCEPTED_HASHES = 200;
/** Git reads for one review. */
export const REVIEW_GIT_TIMEOUT_MS = 500;
/** Rules put in one review, and the longest text of each (the claim answer is size capped). */
export const MAX_REVIEW_RULES = 8;
export const MAX_REVIEW_RULE_CHARS = 400;
/** Findings in one submit. */
export const MAX_REVIEW_FINDINGS = 20;
export const MAX_EVIDENCE_CHARS = 300;

const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const STALE_TMP_MS = 60 * 60 * 1000;
/** The per-session set of files waiting for a review is dropped after a day without a Stop. */
const REVIEW_FILES_TTL_MS = 24 * 60 * 60 * 1000;

export interface ReviewFinding {
  rule_id: string;
  path: string;
  line: number;
  evidence: string;
  fix: string;
  /** Set when the agent disputed this finding: it no longer counts. */
  disputed?: boolean;
}

export type ReviewStatus = "pending" | "findings" | "accepted";

export interface ReviewRecord {
  id: string;
  repo: string;
  /** sha256 of the diff and the sorted rule ids. */
  hash: string;
  diff: string;
  /** The files the diff holds, in path order. */
  files: string[];
  rules: { id: string; text: string }[];
  /** Fixed-text lines about what was left out of the diff. */
  notes: string[];
  findings?: ReviewFinding[];
  status: ReviewStatus;
  /** `catchSession` of the session that asked for the review, for the catch log. */
  session?: string;
}

export interface ReviewDirs {
  dataDir: string;
}

const reviewsDir = (p: ReviewDirs): string => path.join(p.dataDir, "reviews");
const recordFile = (p: ReviewDirs, id: string): string => path.join(reviewsDir(p), `${id}.json`);
const indexFile = (p: ReviewDirs): string => path.join(reviewsDir(p), "index.json");

function sweepTmp(dir: string): void {
  const limit = Date.now() - STALE_TMP_MS;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".tmp")) continue;
    try {
      if (fs.statSync(path.join(dir, name)).mtimeMs < limit) fs.rmSync(path.join(dir, name), { force: true });
    } catch {
      // gone already
    }
  }
}

/** A file that appears whole or not at all (written beside the target, then renamed), mode 0600. */
function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  sweepTmp(path.dirname(file));
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function prune(p: ReviewDirs): void {
  const dir = reviewsDir(p);
  const all: { id: string; mtime: number }[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!isReviewId(id)) continue;
    try {
      all.push({ id, mtime: fs.statSync(path.join(dir, name)).mtimeMs });
    } catch {
      // gone already
    }
  }
  all.sort((a, b) => a.mtime - b.mtime || (a.id < b.id ? -1 : 1));
  for (const old of all.slice(0, Math.max(0, all.length - MAX_STORED_REVIEWS)))
    fs.rmSync(recordFile(p, old.id), { force: true });
}

/** The stored review, or undefined for an unknown id, a bad id or a file that cannot be read. Never throws. */
export function readReview(p: ReviewDirs, id: string): ReviewRecord | undefined {
  if (!isReviewId(id)) return undefined;
  try {
    const r = JSON.parse(fs.readFileSync(recordFile(p, id), "utf8")) as ReviewRecord;
    if (r.id !== id || typeof r.diff !== "string" || !Array.isArray(r.files) || !Array.isArray(r.rules))
      return undefined;
    return r;
  } catch {
    return undefined;
  }
}

/** Writes the review (replacing it) and prunes the folder. */
export function writeReview(p: ReviewDirs, rec: ReviewRecord): void {
  writeAtomic(recordFile(p, rec.id), JSON.stringify(rec));
  prune(p);
}

function readAccepted(p: ReviewDirs): string[] {
  try {
    const j = JSON.parse(fs.readFileSync(indexFile(p), "utf8")) as { accepted?: unknown };
    return Array.isArray(j.accepted) ? j.accepted.filter((h): h is string => typeof h === "string") : [];
  } catch {
    return [];
  }
}

/** True when a review of exactly this diff and these rules ended with no open finding. */
export function isAccepted(p: ReviewDirs, hash: string): boolean {
  return readAccepted(p).includes(hash);
}

/** Remembers the hash as accepted (the last `MAX_ACCEPTED_HASHES` are kept). */
export function markAccepted(p: ReviewDirs, hash: string): void {
  const list = readAccepted(p).filter((h) => h !== hash);
  list.push(hash);
  writeAtomic(indexFile(p), JSON.stringify({ accepted: list.slice(-MAX_ACCEPTED_HASHES) }));
}

/** Findings of the review that are neither disputed nor otherwise resolved. */
export const openFindings = (rec: ReviewRecord): ReviewFinding[] =>
  (rec.findings ?? []).filter((f) => f.disputed !== true);

/** Accepts the review when it has no open finding left. Returns the new status. */
export function settleReview(p: ReviewDirs, rec: ReviewRecord): ReviewStatus {
  const accepted = openFindings(rec).length === 0;
  rec.status = accepted ? "accepted" : "findings";
  writeReview(p, rec);
  if (accepted) markAccepted(p, rec.hash);
  return rec.status;
}

export interface ValidFindings {
  ok: true;
  findings: ReviewFinding[];
}
export interface InvalidFindings {
  ok: false;
  reasons: string[];
}

/**
 * Checks a submit against the review: each finding names a rule of the review, a file of the diff, and evidence that
 * is a substring of the diff. Rejected as a whole, with fixed reasons that never quote the finding.
 */
export function validateFindings(rec: ReviewRecord, input: unknown): ValidFindings | InvalidFindings {
  if (!Array.isArray(input) || input.length > MAX_REVIEW_FINDINGS)
    return { ok: false, reasons: [`findings must be a list of at most ${MAX_REVIEW_FINDINGS}`] };
  const ruleIds = new Set(rec.rules.map((r) => r.id));
  const files = new Set(rec.files);
  const reasons: string[] = [];
  const out: ReviewFinding[] = [];
  input.forEach((raw, i) => {
    const f = raw as Partial<ReviewFinding> | null;
    const at = `finding ${i + 1}`;
    const before = reasons.length;
    if (f === null || typeof f !== "object") {
      reasons.push(`${at}: not an object`);
      return;
    }
    if (typeof f.rule_id !== "string" || !ruleIds.has(f.rule_id))
      reasons.push(`${at}: rule_id is not one of this review's rules`);
    if (typeof f.path !== "string" || !files.has(f.path))
      reasons.push(`${at}: path is not a file of the diff`);
    if (typeof f.line !== "number" || !Number.isInteger(f.line) || f.line < 1)
      reasons.push(`${at}: line must be a positive integer`);
    if (
      typeof f.evidence !== "string" ||
      f.evidence === "" ||
      f.evidence.length > MAX_EVIDENCE_CHARS ||
      !rec.diff.includes(f.evidence)
    )
      reasons.push(`${at}: evidence must be 1 to ${MAX_EVIDENCE_CHARS} characters copied from the diff`);
    if (typeof f.fix !== "string" || f.fix === "" || f.fix.length > 500)
      reasons.push(`${at}: fix must be 1 to 500 characters`);
    if (reasons.length === before)
      out.push({
        rule_id: f.rule_id as string,
        path: f.path as string,
        line: f.line as number,
        evidence: f.evidence as string,
        fix: f.fix as string,
      });
  });
  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, findings: out };
}

// ---- the files waiting for a review (one file per session, a list per repo) ----

const filesFile = (p: ReviewDirs, session: string): string =>
  path.join(reviewsDir(p), `files-${createHash("sha256").update(session).digest("hex").slice(0, 16)}.json`);

/** The files of this session, by repo name, that a judgment rule covers and that no accepted review has cleared. */
export function readReviewFiles(p: ReviewDirs, session: string): Record<string, string[]> {
  const file = filesFile(p, session);
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > REVIEW_FILES_TTL_MS) {
      fs.rmSync(file, { force: true });
      return {};
    }
    const j = JSON.parse(fs.readFileSync(file, "utf8")) as { repos?: unknown };
    const out: Record<string, string[]> = {};
    if (j.repos !== null && typeof j.repos === "object")
      for (const [repo, list] of Object.entries(j.repos as Record<string, unknown>))
        if (Array.isArray(list)) {
          const files = list.filter((f): f is string => typeof f === "string").sort();
          if (files.length > 0) out[repo] = files;
        }
    return out;
  } catch {
    return {};
  }
}

function writeReviewFiles(p: ReviewDirs, session: string, repos: Record<string, string[]>): void {
  if (Object.keys(repos).length === 0) fs.rmSync(filesFile(p, session), { force: true });
  else writeAtomic(filesFile(p, session), JSON.stringify({ repos }));
}

export function addReviewFiles(p: ReviewDirs, session: string, repo: string, files: readonly string[]): void {
  if (files.length === 0) return;
  const all = readReviewFiles(p, session);
  all[repo] = [...new Set([...(all[repo] ?? []), ...files])].sort();
  writeReviewFiles(p, session, all);
}

export function clearReviewFiles(p: ReviewDirs, session: string, repo: string): void {
  const all = readReviewFiles(p, session);
  if (!(repo in all)) return;
  delete all[repo];
  writeReviewFiles(p, session, all);
}

// ---- building the diff ----

export interface PrepareOptions {
  /** `catchSession` of the asking session, stored on the review. */
  session?: string;
  /** Longest each git read may take. Default `REVIEW_GIT_TIMEOUT_MS`; never more than what is left before `deadline`. */
  timeoutMs?: number;
  /** Epoch ms the caller must be done by. Each git read gets at most what is left; with under `MIN_GIT_LEFT_MS` left the review fails. */
  deadline?: number;
  /** The clock for `deadline`; tests pass a fake one. */
  now?: () => number;
}

/** A git read is not started with less than this left before the deadline. */
export const MIN_GIT_LEFT_MS = 50;

/**
 * What `prepareReviewResult` found. `none` means the question was answered (git ran and the diff is empty, or no rule
 * matches); `failed` means it could not be (git failed or ran out of time), so nothing may be concluded from it.
 */
export type PrepareResult =
  | { status: "review"; review: ReviewRecord }
  | { status: "none" }
  | { status: "failed"; reason: string };

export interface ReviewPaths extends ReviewDirs {
  root: string;
  repo: string;
}

function git(root: string, args: string[], timeoutMs: number): { ok: boolean; out: Buffer } {
  const r = spawnSync("git", ["--literal-pathspecs", "-c", "core.quotepath=off", ...args], {
    cwd: root,
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return { ok: r.status === 0 && r.error === undefined, out: r.stdout ?? Buffer.alloc(0) };
}

/** A repo-relative posix path with no `..`, no absolute form and no NUL: safe to hand to git and to join with the root. */
function safeRel(p: string): boolean {
  if (p === "" || p.includes("\0") || p.startsWith("/") || /^[A-Za-z]:/.test(p) || p.includes("\\"))
    return false;
  const n = path.posix.normalize(p);
  return n === p && n !== "." && n !== ".." && !n.startsWith("../");
}

const looksBinary = (buf: Buffer): boolean => buf.subarray(0, 8000).includes(0);

interface Chunk {
  path: string;
  text: string;
}

/** Splits `git diff` output into one chunk per file by scanning for the header line (no regex over the text). */
function splitDiff(text: string, wanted: Set<string>): Chunk[] {
  const marker = "diff --git a/";
  const t = `\n${text}`;
  const starts: number[] = [];
  for (let at = t.indexOf(`\n${marker}`); at >= 0; at = t.indexOf(`\n${marker}`, at + 1)) starts.push(at + 1);
  const out: Chunk[] = [];
  for (let i = 0; i < starts.length; i++) {
    const chunk = t.slice(starts[i], starts[i + 1] ?? t.length);
    const eol = chunk.indexOf("\n");
    const rest = chunk.slice(marker.length, eol < 0 ? chunk.length : eol);
    // `a/X b/X` for a path without renames: X is the first (length - 3) / 2 characters.
    const x = rest.slice(0, (rest.length - 3) / 2);
    if (!wanted.has(x) || rest !== `${x} b/${x}`) continue;
    if (chunk.includes("\nBinary files ") || chunk.includes("\nGIT binary patch")) continue;
    out.push({ path: x, text: chunk.endsWith("\n") ? chunk : `${chunk}\n` });
  }
  return out;
}

function addedChunk(rel: string, body: string): Chunk | undefined {
  if (body === "") return undefined;
  const lines = body.endsWith("\n") ? body.slice(0, -1).split("\n") : body.split("\n");
  const head = `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n`;
  return { path: rel, text: `${head}${lines.map((l) => `+${l}`).join("\n")}\n` };
}

/** Cuts text to `max` characters at a line end. */
function cutLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf("\n", max);
  return text.slice(0, cut > 0 ? cut + 1 : max);
}

/**
 * Builds the review of `files` (repo-relative) against the judgment rules that match them, and stores it. Sensitive
 * paths, binary files, symbolic links and files over 1 MiB are left out. The diff is `git diff HEAD` (untracked files go
 * in as added text), cut to 16 KB at file boundaries. `none` when there is nothing to review: no rule matches the files
 * of the diff, or the diff is empty. `failed` when a git read failed or the deadline left too little time for one, so the
 * caller keeps its files and tries again. An existing review with the same id is returned as stored.
 */
export function prepareReviewResult(
  paths: ReviewPaths,
  rules: readonly JudgmentRule[],
  files: readonly string[],
  opts: PrepareOptions = {},
): PrepareResult {
  if (rules.length === 0) return { status: "none" };
  const clock = opts.now ?? Date.now;
  const cap = opts.timeoutMs ?? REVIEW_GIT_TIMEOUT_MS;
  /** One git read with a timeout recomputed from the time left now; undefined when too little is left or git failed. */
  const run = (args: string[]): Buffer | undefined => {
    const left = opts.deadline === undefined ? Number.POSITIVE_INFINITY : opts.deadline - clock();
    if (left < MIN_GIT_LEFT_MS) return undefined;
    const r = git(paths.root, args, Math.floor(Math.min(cap, left)));
    return r.ok ? r.out : undefined;
  };
  const failed = (what: string): PrepareResult => ({
    status: "failed",
    reason: `git ${what} failed or timed out`,
  });

  const candidates = [...new Set(files)]
    .filter((f) => safeRel(f) && !isSensitive(f))
    .filter((f) => {
      try {
        const st = fs.statSync(path.join(paths.root, f));
        return st.isFile() && st.size <= MAX_REVIEW_FILE_BYTES;
      } catch {
        return true; // gone from disk: a deleted file is a diff too
      }
    })
    .sort();
  if (candidates.length === 0) return { status: "none" };

  const tracked = new Set<string>();
  const ls = run(["ls-files", "-z", "--", ...candidates]);
  if (ls === undefined) return failed("ls-files");
  for (const f of ls.toString("utf8").split("\0")) if (f !== "") tracked.add(f);
  const chunks: Chunk[] = [];
  if (tracked.size > 0) {
    const d = run([
      "diff",
      "HEAD",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--",
      ...[...tracked],
    ]);
    if (d === undefined) return failed("diff");
    chunks.push(...splitDiff(d.toString("utf8"), tracked));
  }
  const links: string[] = [];
  const untracked = candidates.filter((f) => !tracked.has(f));
  if (untracked.length > 0) {
    const others = run(["ls-files", "-z", "--others", "--exclude-standard", "--", ...untracked]);
    if (others === undefined) return failed("ls-files --others");
    let realRoot: string | undefined;
    try {
      realRoot = fs.realpathSync(paths.root);
    } catch {
      realRoot = undefined;
    }
    for (const f of others.toString("utf8").split("\0")) {
      if (f === "") continue;
      try {
        const abs = path.join(paths.root, f);
        // A symbolic link (the file itself or a folder above it) is never followed: it could point out of the repo.
        const inside =
          realRoot !== undefined &&
          fs.realpathSync(abs).startsWith(realRoot + path.sep) &&
          !fs.lstatSync(abs).isSymbolicLink();
        if (!inside) {
          links.push(f);
          continue;
        }
        const buf = fs.readFileSync(abs);
        if (buf.length > MAX_REVIEW_FILE_BYTES || looksBinary(buf)) continue;
        const c = addedChunk(f, buf.toString("utf8"));
        if (c) chunks.push(c);
      } catch {
        // unreadable: left out
      }
    }
  }
  chunks.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (chunks.length === 0) return { status: "none" };

  const notes: string[] = [];
  if (links.length > 0)
    notes.push(
      `left out (symbolic link): ${links
        .slice(0, 10)
        .map((d) => cleanUntrustedText(d, 100))
        .join(", ")}${links.length > 10 ? `, and ${links.length - 10} more` : ""}`,
    );
  let diff = "";
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const c of chunks) {
    if (diff.length + c.text.length <= MAX_REVIEW_DIFF_CHARS) {
      diff += c.text;
      kept.push(c.path);
    } else if (kept.length === 0) {
      diff = cutLines(c.text, MAX_REVIEW_DIFF_CHARS);
      kept.push(c.path);
      notes.push(
        `the diff of ${cleanUntrustedText(c.path, 100)} was cut at ${MAX_REVIEW_DIFF_CHARS} characters`,
      );
    } else dropped.push(c.path);
  }
  if (dropped.length > 0)
    notes.push(
      `left out (diff over ${MAX_REVIEW_DIFF_CHARS} characters): ${dropped
        .slice(0, 10)
        .map((d) => cleanUntrustedText(d, 100))
        .join(", ")}${dropped.length > 10 ? `, and ${dropped.length - 10} more` : ""}`,
    );

  const seen = new Map<string, JudgmentRule>();
  for (const f of kept)
    for (const r of rulesMatching({ forbid: [], judgment: rules }, f).judgment) seen.set(r.id, r);
  if (seen.size === 0) return { status: "none" };
  const matched = [...seen.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  if (matched.length > MAX_REVIEW_RULES)
    notes.push(`${matched.length - MAX_REVIEW_RULES} more rules apply and were not included`);
  const chosen = matched.slice(0, MAX_REVIEW_RULES);
  const hash = createHash("sha256")
    .update(`${diff}\n${chosen.map((r) => r.id).join(",")}`)
    .digest("hex");
  const id = hash.slice(0, 16);
  const existing = readReview(paths, id);
  if (existing) {
    try {
      const now = new Date();
      fs.utimesSync(recordFile(paths, id), now, now);
    } catch {
      // pruned meanwhile: the next write brings it back
    }
    return { status: "review", review: existing };
  }
  const rec: ReviewRecord = {
    id,
    repo: paths.repo,
    hash,
    diff,
    files: kept,
    rules: chosen.map((r) => ({ id: r.id, text: cleanUntrustedText(r.text, MAX_REVIEW_RULE_CHARS) })),
    notes,
    status: "pending",
    ...(opts.session === undefined ? {} : { session: opts.session }),
  };
  writeReview(paths, rec);
  return { status: "review", review: rec };
}

/** `prepareReviewResult` for callers that only want the review: undefined for `none` and for `failed` alike. */
export function prepareReview(
  paths: ReviewPaths,
  rules: readonly JudgmentRule[],
  files: readonly string[],
  opts: PrepareOptions = {},
): ReviewRecord | undefined {
  const r = prepareReviewResult(paths, rules, files, opts);
  return r.status === "review" ? r.review : undefined;
}
