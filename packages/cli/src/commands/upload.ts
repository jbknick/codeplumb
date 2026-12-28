import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import {
  branchTip,
  buildChangeSetOfHead,
  buildMainSnapshotOfHead,
  CodePlumbError,
  type CodePlumbPaths,
  type DryRunPayload,
  defaultBranch,
  type EndpointDrops,
  ensureDataDir,
  loadConfig,
  mergeBase,
  openStore,
  type RuleUseDrops,
  readCredential,
  resetStaleStore,
  resolveTeamSettings,
  resolveTeamTarget,
  snapshotRecords,
  summarisePayload,
  changeSetRecords as teamChangeSetRecords,
  teamClient,
  teamUploadCountsOn,
  totalEndpointDrops,
  untrustedText,
  uploadDescriptions,
} from "@codeplumb/core";
import {
  assertNoSource,
  CloseRequestSchema,
  CollisionsFileSchema,
  changeSetIdForBranch,
  changeSetIdForPr,
  DEFAULT_PART_LIMITS,
  DescriptionsRequestSchema,
  LIMITS,
  type PartLimits,
  type PartRecord,
  parseChangeSetId,
  RepoSchema,
  splitIntoParts,
  supports,
  type UploadCollisions,
  UploadRefused,
  type UploadStart,
  UploadStartSchema,
} from "@codeplumb/protocol";
import type { Command } from "commander";
import { EXIT_ERROR, EXIT_OK, EXIT_REFUSED, fail, resolveCliPaths, writeStdout } from "./shared.js";
import { type CiCounts, readCountsFile } from "./upload-counts.js";

// `codeplumb upload` is the only command that sends an index to a team server. It sends what the payload builders
// return (`core/src/team/upload.ts`), cut into parts and serialized by the two functions below, and nothing else.
// No hook imports this file (a test checks), so no hook ever waits on the network.

const EXIT_USAGE = 2;
const POLL_MS = 2000;
const MAX_IN_FLIGHT = 4;
const MAX_RETRIES = 3;
/** One part is at most about a megabyte; a slow link gets longer than the 5 s of a small request. */
const REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_S = 600;
const SHA_RE = /^[0-9a-f]{40}$/;

export type BodyKind = "main" | "change_set" | "close" | "descriptions";

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
};

/**
 * The one place a JSON request body is written: the payload is checked with the request schema of its route, then
 * serialized compactly with the keys sorted alphabetically at every depth. The begin request (`main`, `change_set`),
 * the close request and the description upload all go through it, so the bytes a dry run shows are the bytes sent.
 */
export function serialiseBody(kind: BodyKind, payload: unknown): string {
  // The guard runs on what was given and on what is about to be written, before either is serialized.
  assertNoSource(payload);
  const checked = (value: unknown): unknown => {
    assertNoSource(value);
    return sortKeys(value);
  };
  if (kind === "close") return JSON.stringify(checked(CloseRequestSchema.parse(payload)));
  if (kind === "descriptions") return JSON.stringify(checked(DescriptionsRequestSchema.parse(payload)));
  const start = UploadStartSchema.parse(payload);
  if (start.kind !== kind) throw new Error(`serialiseBody: a ${start.kind} request is not a ${kind} body`);
  return JSON.stringify(checked(start));
}

/** The one line printed when the guard refuses; the same text on every path (upload, dry run, descriptions). */
const refusalLine = (err: UploadRefused): string => `upload refused: field ${err.path} may carry source`;

/**
 * The begin request for a list of records: the counts per kind, and the commit for a main snapshot. `committedAt` is
 * the commit's time for a main snapshot that carries health: it is sent, with `counts.health_scopes` (also as 0), exactly
 * then. A change set has `counts.health_delta` exactly when it has a `d` record.
 */
export function uploadStart(records: readonly PartRecord[], sha?: string, committedAt?: string): UploadStart {
  const header = records[0];
  if (header?.t === "c") {
    return {
      kind: "change_set",
      counts: {
        nodes: records.filter((r) => r.t === "n").length,
        radius: records.filter((r) => r.t === "r").length,
        // present, also as 0, exactly when the collision list was given to `changeSetRecords`
        ...(header.collisions_total === undefined
          ? {}
          : { collisions: records.filter((r) => r.t === "k").length }),
        ...(records.some((r) => r.t === "d") ? { health_delta: 1 } : {}),
        // exactly when the change set carries `x` records (a server that supports them gets them)
        ...(records.some((r) => r.t === "x")
          ? { endpoint_records: records.filter((r) => r.t === "x").length }
          : {}),
        // exactly when the change set carries a `q` record (one at most)
        ...(records.some((r) => r.t === "q") ? { drift_counts: 1 } : {}),
      },
    };
  }
  if (sha === undefined) throw new Error("a main snapshot needs the sha of the commit it was built from");
  const count = (tag: PartRecord["t"]): number => records.filter((r) => r.t === tag).length;
  return {
    kind: "main",
    sha,
    counts: {
      workspaces: count("w"),
      files: count("f"),
      symbols: count("s"),
      edges: count("e"),
      adapter_nodes: count("a"),
      ...(count("x") > 0 ? { endpoint_records: count("x") } : {}),
      // exactly when the snapshot carries `l` records (a server that supports them gets them)
      ...(count("l") > 0 ? { rule_uses: count("l") } : {}),
      ...(committedAt === undefined ? {} : { health_scopes: count("h") }),
    },
    ...(committedAt === undefined ? {} : { committed_at: committedAt }),
  };
}

/**
 * The begin request and the gzipped parts of an upload, cut to the limits the server's begin response gave (by
 * records and by bytes, each part its own gzip). The sender, the dry run and the guard call this one function.
 */
export function buildUploadParts(
  records: readonly PartRecord[],
  limits: PartLimits,
  sha?: string,
  committedAt?: string,
): { start: UploadStart; parts: Uint8Array[] } {
  const start = guardUpload(records, sha, committedAt);
  // `splitIntoParts` checks every record again before it compresses anything.
  return { start, parts: splitIntoParts(records, limits) };
}

/**
 * The guard of an upload: `assertNoSource` on the begin request and on every record. It runs before the begin request
 * is sent, so a refused upload makes no request at all, and again inside `buildUploadParts` before any part is gzipped.
 */
function guardUpload(records: readonly PartRecord[], sha?: string, committedAt?: string): UploadStart {
  const start = uploadStart(records, sha, committedAt);
  assertNoSource(start);
  for (const record of records) assertNoSource(record);
  return start;
}

/** Everything the command needs from outside, so a test runs it against the fake server with no process. */
export interface UploadContext {
  paths: CodePlumbPaths;
  env: NodeJS.ProcessEnv;
  out(text: string): void;
  err(text: string): void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface UploadOptions {
  /** `--branch [name]`: a branch with no pull request; `true` when the flag has no name (the current branch). */
  branch?: string | true;
  pr?: string;
  base?: string;
  head?: string;
  owner?: string;
  headRef?: string;
  baseBranch?: string;
  title?: string;
  createdAt?: string;
  close?: boolean;
  descriptions?: boolean;
  merged?: boolean;
  forceMain?: boolean;
  /** `--rule-uses`: this main upload carries the uses of each forbid rule, whatever `team.upload.counts` says. */
  ruleUses?: boolean;
  /** `--collisions <file>`: the file the Action's comment step wrote (see `readCollisionsFile`); `--pr` uploads only. */
  collisions?: string;
  /** `--counts <file>`: the gate's JSON report (`check.json`) the Action's gate step wrote; `--pr` uploads only. */
  counts?: string;
  dryRun?: boolean;
  summary?: boolean;
  timeout?: string;
  json?: boolean;
}

const sleepFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A non-empty option, or the environment variable of the same meaning, or undefined. */
function pick(value: string | undefined, env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (value !== undefined && value !== "") return value;
  const fromEnv = env[name];
  return fromEnv === undefined || fromEnv === "" ? undefined : fromEnv;
}

function git(root: string, args: string[]): string | undefined {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const text = r.status === 0 ? r.stdout.trim() : "";
  return text === "" ? undefined : text;
}

/** Whether the checkout is on the repo's default branch (the one `origin/HEAD` names), or why that is not known. */
function branchState(root: string): "default" | "other" | "unknown" {
  const remoteHead = git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  const current = git(root, ["symbolic-ref", "--short", "HEAD"]);
  if (remoteHead === undefined || current === undefined) return "unknown";
  const defaultBranch = remoteHead.startsWith("origin/") ? remoteHead.slice("origin/".length) : remoteHead;
  return current === defaultBranch ? "default" : "other";
}

/** What a branch upload is built from: the branch, the default branch it left, and who pushed it. */
interface BranchArgs {
  name: string;
  base: string;
  owner: string;
}

/** The branch the checkout is on, or undefined on a detached head. */
const currentBranch = (root: string): string | undefined => git(root, ["symbolic-ref", "--short", "HEAD"]);

/**
 * The checks that come before a branch upload, in order. Returns the arguments, or the usage line (exit 2) of the first
 * check that fails. `credentialServer` is the server whose signed-in user may name the owner; a dry run gives none.
 */
function branchArgs(
  ctx: UploadContext,
  opts: UploadOptions,
  credentialServer: string | undefined,
): BranchArgs | string {
  const root = ctx.paths.root;
  const name = opts.branch === true ? currentBranch(root) : opts.branch;
  if (name === undefined || name === "") return "no branch name: pass --branch <name>";
  let base: string;
  try {
    base = defaultBranch(root, opts.baseBranch === "" ? undefined : opts.baseBranch);
  } catch (err) {
    if (err instanceof CodePlumbError && err.code === "no_default_branch") return err.message;
    throw err;
  }
  if (name === base) return "the default branch uploads as the snapshot";
  const actor = pick(undefined, ctx.env, "GITHUB_ACTOR");
  const owner =
    actor ?? (credentialServer === undefined ? undefined : readCredential(credentialServer, ctx.env)?.user);
  if (owner === undefined || owner === "") return "no owner: run codeplumb team login or set GITHUB_ACTOR";
  const tip = branchTip(root, name);
  if (tip === undefined) return `unknown branch ${name}: it is neither a local branch nor origin/${name}`;
  if (mergeBase(root, base, tip) === null) {
    return `no merge base with ${base}: fetch more history (for example actions/checkout with fetch-depth: 0)`;
  }
  return { name, base, owner };
}

/** The repo a branch close names: `GITHUB_REPOSITORY` when set (a delete event has no checkout of the branch), else `origin`. */
function closeRepo(ctx: UploadContext): string | undefined {
  const fromEnv = pick(undefined, ctx.env, "GITHUB_REPOSITORY");
  if (fromEnv === undefined) return ctx.paths.repo;
  return RepoSchema.safeParse(fromEnv).success ? fromEnv : undefined;
}

/**
 * What `--collisions <file>` holds: `{ "collisions": Collision[], "collisions_total": number }`, written by the
 * Action's comment step (the list its count line was taken from, all tiers, at most 50 entries in the engine's order).
 * Returns the list to send, or the reason the file cannot be used. The check is as strict as a server's, so a bad file
 * costs the collisions and never the upload: the file must parse with `CollisionsFileSchema` (strict, a safe integer
 * total), and every entry must have `a` below `b`, name the change set being uploaded, have its other side in the same
 * repo, have a `land_first` that is `a` or `b` when set, and appear once (a pair twice would be one row twice). One
 * bad entry refuses the whole file. A longer list is cut to its first 50 and the total is kept. Nothing in the file is
 * printed.
 */
export function readCollisionsFile(file: string, changeSetId: string): UploadCollisions | string {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? "the file does not exist"
      : "the file is not JSON";
  }
  const shape = CollisionsFileSchema.safeParse(raw);
  if (!shape.success) {
    const o = raw as { collisions?: unknown; collisions_total?: unknown } | null;
    if (typeof o !== "object" || o === null || !Array.isArray(o.collisions))
      return "the file has no collisions list";
    if (o.collisions_total === undefined || typeof o.collisions_total !== "number")
      return "the file has no valid total";
    if (!Number.isSafeInteger(o.collisions_total) || o.collisions_total < 0)
      return "the file has no valid total";
    if (Object.keys(o).some((k) => k !== "collisions" && k !== "collisions_total"))
      return "the file has a key that is not known";
    return "an entry is not a collision";
  }
  const { collisions: list, collisions_total: total } = shape.data;
  if (!Number.isSafeInteger(total)) return "the file has no valid total";
  const repo = parseChangeSetId(changeSetId)?.repo;
  const seen = new Set<string>();
  for (const c of list) {
    if (c.a !== changeSetId && c.b !== changeSetId) return "an entry is not a collision of this pull request";
    if (!(c.a < c.b)) return "an entry does not have a before b";
    if (parseChangeSetId(c.a)?.repo !== repo || parseChangeSetId(c.b)?.repo !== repo) {
      return "an entry names a change set of another repo";
    }
    if (c.land_first !== undefined && c.land_first !== c.a && c.land_first !== c.b) {
      return "an entry's land_first is neither of its change sets";
    }
    const pair = `${c.a}\n${c.b}`;
    if (seen.has(pair)) return "the same pair is listed twice";
    seen.add(pair);
  }
  return { list: list.slice(0, LIMITS.collisions), total: Math.max(total, list.length) };
}

const seconds = (ms: number): number => Math.round(ms / 100) / 10;

/** The line a failed request prints; it names the `CodePlumbError` code and never holds the token. */
function describeFailure(err: CodePlumbError): string {
  // A 402's message is what the Action shows, so it is cleaned here.
  if (refusedByServer(err)) return `${err.code}: ${untrustedText(err.message, 500)}`;
  if (err.answer?.error === "budget") return "Daily upload budget used; try again later.";
  if (err.code === "team_unauthorized") {
    return "team_unauthorized: The server did not accept the token. Run codeplumb team login.";
  }
  return `${err.code}: ${err.message}`;
}

/** A 402: the server does not take this upload. It exits `EXIT_REFUSED`, not `EXIT_ERROR`. */
const refusedByServer = (err: unknown): boolean =>
  err instanceof CodePlumbError && err.answer?.status === 402;

/** A part answered 5xx, or not at all, is sent again; everything else the server said is final. */
function retriable(err: unknown): boolean {
  if (!(err instanceof CodePlumbError)) return false;
  return (
    err.code === "team_unreachable" || (err.code === "team_rejected" && (err.answer?.status ?? 0) >= 500)
  );
}

export async function runUpload(ctx: UploadContext, opts: UploadOptions): Promise<number> {
  const usage = (message: string): number => {
    ctx.err(`${message}\n`);
    return EXIT_USAGE;
  };

  // 1. Usage: nothing below runs on a bad command line.
  if (opts.summary === true && opts.dryRun !== true) return usage("--summary needs --dry-run");
  if (opts.dryRun === true && opts.json === true) {
    return usage("--json can't be used with --dry-run; the dry run prints the payload");
  }
  if (opts.descriptions === true && (opts.pr !== undefined || opts.close === true)) {
    return usage("--descriptions cannot be combined with --pr or --close");
  }
  let pr: number | undefined;
  if (opts.pr !== undefined) {
    if (!/^[1-9]\d{0,8}$/.test(opts.pr)) return usage("--pr must be a pull request number");
    pr = Number(opts.pr);
  }
  const timeoutS = opts.timeout === undefined ? DEFAULT_TIMEOUT_S : Number(opts.timeout);
  if (!(timeoutS > 0) || !Number.isFinite(timeoutS))
    return usage("--timeout must be a number of seconds above 0");
  if (opts.merged === true && opts.close !== true) return usage("--merged only applies to --close");
  if (opts.collisions !== undefined && (pr === undefined || opts.close === true)) {
    return usage("--collisions only applies to a --pr upload (not --close)");
  }
  if (opts.counts !== undefined && (pr === undefined || opts.close === true)) {
    return usage("--counts only applies to a --pr upload (not --close)");
  }
  const branchMode = opts.branch !== undefined;
  if (branchMode && (pr !== undefined || opts.descriptions === true || opts.forceMain === true)) {
    return usage("--branch cannot be combined with --pr, --descriptions or --force-main");
  }
  if (branchMode && opts.merged === true) return usage("--merged does not apply to --branch");
  if (opts.ruleUses === true && (branchMode || pr !== undefined || opts.close || opts.descriptions)) {
    return usage("--rule-uses only applies to a main upload");
  }
  if (!branchMode && opts.close === true && (pr === undefined || (opts.head ?? "") === "")) {
    return usage("--close needs --pr and --head");
  }
  const owner = pick(opts.owner, ctx.env, "CODEPLUMB_PR_OWNER");
  const headRef = pick(opts.headRef, ctx.env, "CODEPLUMB_PR_HEAD_REF");
  const baseBranch = pick(opts.baseBranch, ctx.env, "CODEPLUMB_PR_BASE_BRANCH");
  const base = opts.base === "" ? undefined : opts.base;
  const head = opts.head === "" ? undefined : opts.head;
  if (opts.close !== true && pr !== undefined) {
    if (
      base === undefined ||
      head === undefined ||
      owner === undefined ||
      headRef === undefined ||
      baseBranch === undefined
    ) {
      return usage("--pr needs --base, --head, --owner, --head-ref and --base-branch");
    }
  }

  if (opts.dryRun === true) {
    return runDryRun(ctx, opts, { pr, base, head, owner, headRef, baseBranch });
  }

  let secret: string | null = null;
  const scrub = (text: string): string => (secret === null ? text : text.split(secret).join("***"));
  const now = ctx.now ?? Date.now;
  const sleep = ctx.sleep ?? sleepFor;
  const progress = (text: string): void => {
    if (opts.json !== true) ctx.out(`${text}\n`);
  };
  const repo = ctx.paths.repo;
  // The clock for "done in" and --timeout: it restarts just before the begin request, so local work is not counted.
  let started = now();
  const kind: "main" | "change_set" | "close" =
    opts.close === true ? "close" : pr === undefined && !branchMode ? "main" : "change_set";
  let emitted = false;
  const result = (status: string, uploadId?: string, error?: string): void => {
    if (opts.json !== true || emitted) return;
    emitted = true;
    const body = {
      kind,
      status,
      ...(uploadId === undefined ? {} : { upload_id: uploadId }),
      ...(error === undefined ? {} : { error }),
      seconds: seconds(now() - started),
    };
    ctx.out(`${JSON.stringify(body)}\n`);
  };

  /** An exit-1 refusal: one `failed` object under --json, and the reason on stderr. */
  const refuse = (text: string): number => {
    result("failed", undefined, text);
    ctx.err(`${text}\n`);
    return EXIT_ERROR;
  };

  // 2. Who we talk to. With no server and organization nothing is sent and nothing is read from the repo.
  const config = loadConfig(ctx.paths);
  const target = resolveTeamTarget(ctx.paths, config, ctx.env);
  if (target === null) {
    if (opts.json === true && opts.descriptions === true) {
      ctx.out(`${JSON.stringify({ status: "skipped", sent: 0, stored: 0, reason: "no team" })}\n`);
    } else if (opts.json === true) result("skipped");
    else ctx.out("No team configured; nothing uploaded.\n");
    return EXIT_OK;
  }
  if (opts.descriptions === true) return runDescriptionUpload(ctx, opts, target);
  const token = target.token;
  if (token === null) return refuse("No token. Set CODEPLUMB_TOKEN, or run codeplumb team login.");
  secret = token;

  try {
    const client = teamClient(ctx.paths, target.config, {
      env: ctx.env,
      server: target.server,
      org: target.org,
      token,
      timeoutMs: REQUEST_TIMEOUT_MS,
      ...(ctx.fetch === undefined ? {} : { fetch: ctx.fetch }),
    });

    // 3a. A branch close sends no graph and needs no checkout of the branch (it may be deleted).
    if (opts.close === true && branchMode) {
      const name = opts.branch === true ? currentBranch(ctx.paths.root) : opts.branch;
      if (name === undefined || name === "") return usage("no branch name: pass --branch <name>");
      const closeTo = closeRepo(ctx);
      if (closeTo === undefined) return usage("GITHUB_REPOSITORY is not of the form owner/name");
      const answer = await client.closeChangeSet(
        closeTo,
        changeSetIdForBranch(closeTo, name),
        serialiseBody("close", { merged: false }),
      );
      if (answer.closed) {
        result("closed");
        progress(`Closed ${closeTo} branch ${name}.`);
      } else {
        result("done");
        progress(`Nothing to close for ${closeTo} branch ${name}.`);
      }
      return EXIT_OK;
    }

    // 3. A close sends no graph.
    if (opts.close === true) {
      const n = pr as number;
      const sha = resolveSha(ctx.paths.root, head as string);
      if (sha === undefined)
        return usage(`--head ${head} is not a commit here; pass its full 40-character sha`);
      const answer = await client.closeChangeSet(
        repo,
        changeSetIdForPr(repo, n),
        serialiseBody("close", { head_sha: sha, merged: opts.merged === true }),
      );
      if (answer.closed) {
        result("closed");
        progress(`Closed ${repo}#${n} (${opts.merged === true ? "merged" : "not merged"}).`);
      } else {
        result("done");
        progress(`Nothing to close for ${repo}#${n}.`);
      }
      return EXIT_OK;
    }

    // 4a. A branch upload: the checks that need nothing from the network come first.
    let branch: BranchArgs | undefined;
    if (branchMode) {
      const checked = branchArgs(ctx, opts, target.server);
      if (typeof checked === "string") return usage(checked);
      branch = checked;
    }

    // 4. A main snapshot only from the default branch.
    if (pr === undefined && !branchMode && opts.forceMain !== true) {
      const state = branchState(ctx.paths.root);
      if (state === "unknown") {
        return refuse(
          "Cannot tell whether this is the default branch. Pass --force-main to upload this checkout as main.",
        );
      }
      if (state === "other") {
        return refuse("Not on the default branch. Pass --force-main to upload this checkout as main.");
      }
    }

    // 5. The payload: from the index, by the builders, nothing else.
    const loaded = await loadRecords(ctx, opts, {
      pr,
      base,
      head,
      owner,
      headRef,
      baseBranch,
      branch,
      // The collisions go only to a server that knows them (protocol 4); an older one gets exactly what it always got.
      collisions: async (id) => {
        const found = collisionsOf(ctx, opts, id);
        if (found === undefined) return undefined;
        try {
          await client.ready();
        } catch {
          return undefined; // the begin request asks again and reports the failure
        }
        return supports(client.serverProtocol(), "collisions") ? found : undefined;
      },
      // The gate's counts go only to a server that knows them (protocol 6), and only when the file is usable.
      counts: async () => {
        const found = countsOf(ctx, opts, base);
        if (found === undefined) return undefined;
        try {
          await client.ready();
        } catch {
          return undefined; // the begin request asks again and reports the failure
        }
        if (supports(client.serverProtocol(), "drift_counts")) return found;
        ctx.err(`drift_counts: not sent (server protocol ${client.serverProtocol()})\n`);
        return undefined;
      },
    });
    const { warnings, sha, targetId, announce } = loaded;
    let records = loaded.records;
    let committedAt = loaded.committedAt;
    for (const w of new Set(warnings)) ctx.err(`${w}\n`);

    // 6. Begin, send the parts, poll.
    guardUpload(records, sha, committedAt); // refuses before the begin request, so a refused upload sends nothing
    progress(announce);
    // The health numbers go only to a server that speaks protocol 5; an older one gets what it always got. The
    // version is read after the guard, so a refused upload still makes no request.
    if (carriesHealth(records, committedAt) || carriesEndpoints(records) || carriesRuleUses(records)) {
      try {
        await client.ready();
      } catch {
        // the begin request asks again and reports the failure
      }
      if (carriesHealth(records, committedAt) && !healthKnown(client)) {
        records = withoutHealth(records);
        committedAt = undefined;
        progress(`health: not sent (server protocol ${client.serverProtocol()})`);
      }
      // A server that takes health records but not the file-size numbers gets each record with its nine older keys.
      if (carriesFileSizes(records) && !fileSizesKnown(client)) records = withoutFileSizes(records);
      // An older server gets no `x` record and no count, and no message: it never knew them.
      if (carriesEndpoints(records) && !endpointsKnown(client)) records = withoutEndpoints(records);
      // The same for the `l` records and the `rule_uses` count.
      if (carriesRuleUses(records) && !ruleUsesKnown(client)) records = withoutRuleUses(records);
    }
    started = now();
    const begin = (recs: readonly PartRecord[]) =>
      client.beginUpload(repo, serialiseBody(kind, uploadStart(recs, sha, committedAt)), targetId);
    // The version was learned before the records were built, and the server may have changed since (a rolling
    // deploy). Every response says its server's version, so the answer to the begin request, or the refusal of it, shows
    // it. The begin request fixes the counts, so records built for a server with collisions cannot be sent to one
    // without: they are rebuilt without them and begun again (a new begin supersedes the first), once. The same holds
    // for the health records and `committed_at`.
    const outdated = (): boolean =>
      (carriesCollisions(records) && !collisionsKnown(client)) ||
      (carriesHealth(records, committedAt) && !healthKnown(client)) ||
      (carriesFileSizes(records) && !fileSizesKnown(client)) ||
      (carriesEndpoints(records) && !endpointsKnown(client)) ||
      (carriesRuleUses(records) && !ruleUsesKnown(client)) ||
      (carriesDrift(records) && !driftKnown(client));
    let begun: Awaited<ReturnType<typeof begin>> | undefined;
    try {
      begun = await begin(records);
    } catch (err) {
      if (!(err instanceof CodePlumbError) || !outdated()) throw err;
    }
    if (begun === undefined || outdated()) {
      if (!collisionsKnown(client)) records = withoutCollisions(records);
      if (!healthKnown(client)) {
        records = withoutHealth(records);
        committedAt = undefined;
      }
      if (!fileSizesKnown(client)) records = withoutFileSizes(records);
      if (!endpointsKnown(client)) records = withoutEndpoints(records);
      if (!ruleUsesKnown(client)) records = withoutRuleUses(records);
      if (!driftKnown(client)) records = records.filter((r) => r.t !== "q");
      begun = await begin(records);
    }
    const { parts } = buildUploadParts(records, begun, sha, committedAt);
    if (parts.length === 0) {
      return refuse("Nothing to upload.");
    }
    if (parts.length > begun.max_parts) {
      return refuse(`The upload needs ${parts.length} parts; the server takes at most ${begun.max_parts}.`);
    }
    await sendParts(client, begun.upload_id, parts, sleep);

    let last = "";
    for (;;) {
      const status = await client.uploadStatus(begun.upload_id);
      if (status.status === "done" || status.status === "superseded") {
        result(status.status, begun.upload_id);
        const took = seconds(now() - started);
        progress(
          status.status === "done"
            ? `done in ${took.toFixed(1)} s`
            : `superseded by a newer upload after ${took.toFixed(1)} s`,
        );
        return EXIT_OK;
      }
      if (status.status === "failed") {
        result("failed", begun.upload_id, scrub(status.error ?? "the server gave no reason"));
        ctx.err(`codeplumb: upload failed: ${scrub(status.error ?? "the server gave no reason")}\n`);
        return EXIT_ERROR;
      }
      if (status.status !== last) {
        last = status.status;
        progress(status.status);
      }
      if (now() - started >= timeoutS * 1000) {
        result("failed", begun.upload_id);
        ctx.err(`codeplumb: timed out after ${timeoutS} s; the server had not finished the upload.\n`);
        return EXIT_ERROR;
      }
      await sleep(POLL_MS);
    }
  } catch (err) {
    if (err instanceof UploadRefused) return refuse(refusalLine(err));
    const line =
      err instanceof CodePlumbError
        ? scrub(describeFailure(err))
        : `codeplumb: ${scrub(err instanceof Error ? err.message : String(err))}`;
    result("failed", undefined, line.replace(/^codeplumb: /, ""));
    ctx.err(`${line}\n`);
    return refusedByServer(err) ? EXIT_REFUSED : EXIT_ERROR;
  }
}

/** The command-line values that pick what a pull request upload is built from. */
interface PrArgs {
  pr: number | undefined;
  base: string | undefined;
  head: string | undefined;
  owner: string | undefined;
  headRef: string | undefined;
  baseBranch: string | undefined;
  /** Set for `--branch`: what the change set of a pushed branch is built from. */
  branch?: BranchArgs | undefined;
  /** For a pull request upload: the collisions to send for the change set with this id, or undefined to send none. */
  collisions?: ((changeSetId: string) => Promise<UploadCollisions | undefined>) | undefined;
  /** For a pull request upload: the gate's counts to send with the change set, or undefined to send none. */
  counts?: (() => Promise<CiCounts | undefined>) | undefined;
}

/** Whether the records carry the gate's counts: a `q` record. */
const carriesDrift = (records: readonly PartRecord[]): boolean => records.some((r) => r.t === "q");

/** Whether the server's latest answer says it takes the gate's counts. */
const driftKnown = (client: { serverProtocol(): number }): boolean =>
  supports(client.serverProtocol(), "drift_counts");

/** The counts `--counts` names; an unusable file is one stderr line and no counts. */
function countsOf(ctx: UploadContext, opts: UploadOptions, base: string | undefined): CiCounts | undefined {
  if (opts.counts === undefined) return undefined;
  const found = readCountsFile(opts.counts, {
    root: ctx.paths.root,
    base: base ?? "",
    now: new Date((ctx.now ?? Date.now)()),
  });
  if ("reason" in found) {
    ctx.err(`drift_counts: not sent (${found.reason})\n`);
    return undefined;
  }
  return found.counts;
}

/** Whether the records carry collisions: a `c` record with `collisions_total`. */
const carriesCollisions = (records: readonly PartRecord[]): boolean =>
  records[0]?.t === "c" && records[0].collisions_total !== undefined;

/** The records of an upload that was built with collisions, as they would have been built without. */
function withoutCollisions(records: readonly PartRecord[]): PartRecord[] {
  return records.flatMap((r): PartRecord[] => {
    if (r.t === "k") return [];
    if (r.t === "c") {
      const { collisions_total: _total, ...rest } = r;
      return [rest];
    }
    return [r];
  });
}

/** Whether the server's latest answer says it takes collisions. */
const collisionsKnown = (client: { serverProtocol(): number }): boolean =>
  supports(client.serverProtocol(), "collisions");

/** Whether the records carry health: `h` or `d` records, or the `committed_at` of a main snapshot. */
const carriesHealth = (records: readonly PartRecord[], committedAt: string | undefined): boolean =>
  committedAt !== undefined || records.some((r) => r.t === "h" || r.t === "d");

/** The records of an upload that was built with health, as they would have been built without. */
const withoutHealth = (records: readonly PartRecord[]): PartRecord[] =>
  records.filter((r) => r.t !== "h" && r.t !== "d");

/** Whether the server's latest answer says it takes health records. */
const healthKnown = (client: { serverProtocol(): number }): boolean =>
  supports(client.serverProtocol(), "health");

/** Whether a health record carries `large_files` or `max_file_lines`. */
const carriesFileSizes = (records: readonly PartRecord[]): boolean =>
  records.some(
    (r) => r.t === "h" && (r.metrics.large_files !== undefined || r.metrics.max_file_lines !== undefined),
  );

/** The health records with their nine older keys only, as a server below protocol 9 validates them. */
const withoutFileSizes = (records: readonly PartRecord[]): PartRecord[] =>
  records.map((r) => {
    if (r.t !== "h") return r;
    const { large_files: _large, max_file_lines: _max, ...metrics } = r.metrics;
    return { ...r, metrics };
  });

/** Whether the server's latest answer says it takes the file-size numbers of a health record. */
const fileSizesKnown = (client: { serverProtocol(): number }): boolean =>
  supports(client.serverProtocol(), "file_sizes");

/** Whether the records carry endpoint records: an `x` record. */
const carriesEndpoints = (records: readonly PartRecord[]): boolean => records.some((r) => r.t === "x");

/** The records of an upload that was built with endpoint records, as they would have been built without. */
const withoutEndpoints = (records: readonly PartRecord[]): PartRecord[] => records.filter((r) => r.t !== "x");

/** Whether the server's latest answer says it takes endpoint records. */
const endpointsKnown = (client: { serverProtocol(): number }): boolean =>
  supports(client.serverProtocol(), "endpoints");

/** Whether the records carry rule-use records: an `l` record. */
const carriesRuleUses = (records: readonly PartRecord[]): boolean => records.some((r) => r.t === "l");

/** The records of an upload that was built with rule-use records, as they would have been built without. */
const withoutRuleUses = (records: readonly PartRecord[]): PartRecord[] => records.filter((r) => r.t !== "l");

/** Whether the server's latest answer says it takes rule-use records. */
const ruleUsesKnown = (client: { serverProtocol(): number }): boolean =>
  supports(client.serverProtocol(), "rule_uses");

/**
 * The line a dry run says about rule-use records: how many are sent, and how many forbid rules were left out and why
 * (an id the protocol does not accept, a pattern that timed out, more than 200 rules). None when there is nothing to say.
 */
export function ruleUseLines(records: readonly PartRecord[], drops: RuleUseDrops | undefined): string[] {
  const sent = records.filter((r) => r.t === "l").length;
  const notRun = drops?.not_run ?? 0;
  const left = drops === undefined ? 0 : drops.bad_id + drops.timed_out + notRun + drops.over_limit;
  if (sent === 0 && left === 0) return [];
  let line = `rule_uses: ${sent} records`;
  if (drops !== undefined && left > 0) {
    line += `; left out: ${drops.bad_id} with an id the protocol does not accept, ${drops.timed_out} that timed out, ${notRun > 0 ? `${notRun} that could not run, ` : ""}${drops.over_limit} beyond the first ${LIMITS.rule_uses} by id`;
  }
  return [line];
}

/**
 * The line a dry run says about endpoint records: how many are sent by side, how many have a base that was not read,
 * and how many were left out and why. None when there is nothing to say.
 */
export function endpointLines(records: readonly PartRecord[], drops: EndpointDrops | undefined): string[] {
  const sent = records.flatMap((r) => (r.t === "x" ? [r] : []));
  const left = drops === undefined ? 0 : totalEndpointDrops(drops);
  if (sent.length === 0 && left === 0) return [];
  const n = (side: string): number => sent.filter((r) => r.side === side).length;
  const unread = sent.filter((r) => r.base_unread === true).length;
  let line = `endpoints: ${sent.length} records (${n("serves")} serves, ${n("calls")} calls, ${unread} with a base that was not read)`;
  if (drops !== undefined && left > 0) {
    line += `; left out: ${drops.no_literal} without a literal segment, ${drops.host_like} that start like a scheme, user-info or host name, ${drops.method} with a method the protocol does not know, ${drops.invalid} that the segment rules refuse`;
  }
  return [line];
}

/** The list `--collisions` names for this change set; an unusable file is one stderr line and no collisions. */
function collisionsOf(ctx: UploadContext, opts: UploadOptions, id: string): UploadCollisions | undefined {
  if (opts.collisions === undefined) return undefined;
  const found = readCollisionsFile(opts.collisions, id);
  if (typeof found === "string") {
    ctx.err(`collisions not uploaded: ${found}\n`);
    return undefined;
  }
  return found;
}

interface LoadedRecords {
  records: PartRecord[];
  warnings: string[];
  sha: string | undefined;
  targetId: string;
  announce: string;
  /** The commit's time, when a main snapshot carries health. */
  committedAt?: string | undefined;
  /** The endpoint records left out of the payload, by reason (the dry run prints them). */
  endpointDrops?: EndpointDrops | undefined;
  /** The forbid rules left out of the rule-use records, by reason (the dry run prints them). */
  ruleUseDrops?: RuleUseDrops | undefined;
}

/** The records of a main snapshot or a change set, from the index by the payload builders. The one place they are built. */
async function loadRecords(ctx: UploadContext, opts: UploadOptions, a: PrArgs): Promise<LoadedRecords> {
  const repo = ctx.paths.repo;
  if (a.pr === undefined && a.branch === undefined) {
    // The main snapshot never comes from the user's own index: it is built from a fresh index of HEAD.
    // Health is always built; the sender drops it for a server that does not speak protocol 5 (`runUpload`).
    // The rule uses are counted only with `--rule-uses` or `team.upload.counts` on, and a forbid rule in the checkout.
    const built = await buildMainSnapshotOfHead(ctx.paths, {
      health: true,
      ruleUses: opts.ruleUses === true || teamUploadCountsOn(loadConfig(ctx.paths)),
    });
    const sha = built.snapshot.sha;
    return {
      ruleUseDrops: built.ruleUseDrops,
      committedAt: built.snapshot.health?.committed_at,
      records: snapshotRecords(built.snapshot),
      warnings: built.warnings,
      endpointDrops: built.endpointDrops,
      sha,
      targetId: "main",
      announce: `Uploading main snapshot for ${repo} (${sha.slice(0, 7)})...`,
    };
  }
  // A change set never comes from the user's own store, whose main layer can hold the working tree: its radius is
  // computed on a fresh index of HEAD, so an untracked or edited file changes nothing in the body.
  if (a.branch !== undefined) {
    // `updated_at` is the client's clock; a test moves it with `ctx.now`.
    const now = new Date((ctx.now ?? Date.now)()).toISOString();
    const built = await buildChangeSetOfHead(ctx.paths, {
      source: "branch",
      ref: a.branch.name,
      base_branch: a.branch.base,
      owner: a.branch.owner,
      now,
    });
    return {
      records: teamChangeSetRecords(built.changeSet),
      warnings: built.warnings,
      endpointDrops: built.endpointDrops,
      sha: undefined,
      targetId: built.changeSet.id,
      announce: `Uploading change set for ${repo} branch ${a.branch.name}...`,
    };
  }
  const title = pick(opts.title, ctx.env, "CODEPLUMB_PR_TITLE");
  const createdAt = pick(opts.createdAt, ctx.env, "CODEPLUMB_PR_CREATED_AT");
  const built = await buildChangeSetOfHead(ctx.paths, {
    base: a.base as string,
    head: a.head as string,
    pr: a.pr as number,
    owner: a.owner as string,
    head_ref: a.headRef as string,
    base_branch: a.baseBranch as string,
    ...(title === undefined ? {} : { title }),
    ...(createdAt === undefined ? {} : { created_at: createdAt }),
  });
  const collisions = a.collisions === undefined ? undefined : await a.collisions(built.changeSet.id);
  const counts = a.counts === undefined ? undefined : await a.counts();
  return {
    records: teamChangeSetRecords(
      counts === undefined ? built.changeSet : { ...built.changeSet, drift_counts: counts },
      collisions,
    ),
    warnings: built.warnings,
    endpointDrops: built.endpointDrops,
    sha: undefined,
    targetId: built.changeSet.id,
    announce: `Uploading change set for ${repo}#${a.pr}...`,
  };
}

/**
 * The lines a dry run says about health, from the records it is about to print: `health: <n> scopes (<r> repo, <w>
 * workspaces, <g> groups)` for a main snapshot and `health_delta: <name> <n>, ...` for a pull request. None when the
 * records carry no health.
 */
export function healthLines(records: readonly PartRecord[], committedAt: string | undefined): string[] {
  const lines: string[] = [];
  const scopes = records.flatMap((r) => (r.t === "h" ? [r] : []));
  if (committedAt !== undefined || scopes.length > 0) {
    const n = (kind: string): number => scopes.filter((s) => s.kind === kind).length;
    lines.push(
      `health: ${scopes.length} scopes (${n("repo")} repo, ${n("workspace")} workspaces, ${n("group")} groups)`,
    );
  }
  for (const r of records) {
    if (r.t !== "d") continue;
    lines.push(
      `health_delta: dup_added ${r.dup_added}, dup_removed ${r.dup_removed}, crossings_added ${r.crossings_added}, radius_direct ${r.radius_direct}, radius_potential ${r.radius_potential}, radius_reachable ${r.radius_reachable}, areas ${r.areas.length}`,
    );
  }
  return lines;
}

/** The one line a dry run ends with on stderr. */
const DRY_RUN_LINE = "dry run: nothing was sent\n";

/**
 * `codeplumb upload --dry-run`: prints what the real command would send and sends nothing. It never reads the team
 * target, a token or a credentials file and never makes a request; the bodies come from the functions the real upload
 * sends from (`loadRecords`, `buildUploadParts`, `serialiseBody`, `uploadDescriptions`), cut to the protocol's default
 * limits because no server is asked for its own. A dry run behaves as if `--force-main` were given.
 */
async function runDryRun(ctx: UploadContext, opts: UploadOptions, a: PrArgs): Promise<number> {
  const finish = (): number => {
    ctx.err(DRY_RUN_LINE);
    return EXIT_OK;
  };
  const summary = (payload: DryRunPayload): string =>
    `${JSON.stringify(sortKeys(summarisePayload(payload)))}\n`;
  try {
    if (opts.descriptions === true) {
      // The switch only: an empty environment, so no server, organization or token is looked at.
      const enabled = resolveTeamSettings(loadConfig(ctx.paths), {}).upload.descriptions;
      if (!enabled) {
        ctx.err("Description upload is switched off (team.upload.descriptions).\n");
        return finish();
      }
      resetStaleStore(ctx.paths);
      ensureDataDir(ctx.paths);
      const store = openStore(ctx.paths.dbPath, { overlayPath: ctx.paths.overlayPath, repo: ctx.paths.repo });
      const bodies: string[] = [];
      try {
        const result = await uploadDescriptions(
          store,
          {
            putDescriptions: async (body) => {
              bodies.push(body as string);
              return { stored: 0 };
            },
          },
          ctx.paths.repo,
          { enabled, serialise: (payload) => serialiseBody("descriptions", payload) },
        );
        if (result.skipped > 0) {
          ctx.err(`${result.skipped} descriptions do not fit the wire format and were not sent.\n`);
        }
      } finally {
        store.close();
      }
      if (bodies.length === 0) ctx.err("no descriptions to send\n");
      else
        ctx.out(
          opts.summary === true
            ? summary({ kind: "descriptions", bodies })
            : bodies.map((b) => `${b}\n`).join(""),
        );
      return finish();
    }

    if (opts.close === true && opts.branch !== undefined) {
      const body = serialiseBody("close", { merged: false });
      ctx.out(opts.summary === true ? summary({ kind: "close", body }) : `${body}\n`);
      return finish();
    }

    if (opts.close === true) {
      const sha = resolveSha(ctx.paths.root, a.head as string);
      if (sha === undefined) {
        ctx.err(`--head ${a.head} is not a commit here; pass its full 40-character sha\n`);
        return EXIT_USAGE;
      }
      const body = serialiseBody("close", { head_sha: sha, merged: opts.merged === true });
      ctx.out(opts.summary === true ? summary({ kind: "close", body }) : `${body}\n`);
      return finish();
    }

    let args = a;
    if (opts.branch !== undefined) {
      // A dry run reads no credentials file, so the owner can only come from GITHUB_ACTOR.
      const checked = branchArgs(ctx, opts, undefined);
      if (typeof checked === "string") {
        ctx.err(`${checked}\n`);
        return EXIT_USAGE;
      }
      args = { ...a, branch: checked };
    }
    // A dry run asks no server which version it speaks, so it shows the collisions a current server would get.
    const { records, warnings, sha, committedAt, endpointDrops, ruleUseDrops } = await loadRecords(
      ctx,
      opts,
      {
        ...args,
        collisions: async (id) => collisionsOf(ctx, opts, id),
        counts: async () => countsOf(ctx, opts, a.base),
      },
    );
    for (const w of new Set(warnings)) ctx.err(`${w}\n`);
    const kind = a.pr === undefined && opts.branch === undefined ? "main" : "change_set";
    const { start, parts } = buildUploadParts(records, DEFAULT_PART_LIMITS, sha, committedAt);
    // The health lines are for the person reading the terminal; stdout stays exactly what would be sent.
    for (const line of healthLines(records, committedAt)) ctx.err(`${line}\n`);
    for (const line of endpointLines(records, endpointDrops)) ctx.err(`${line}\n`);
    for (const line of ruleUseLines(records, ruleUseDrops)) ctx.err(`${line}\n`);
    const q = records.find((r) => r.t === "q");
    if (q !== undefined) ctx.err(`drift_counts: ${q.rows.length} rows (month ${q.month})\n`);
    if (parts.length === 0) {
      ctx.err("Nothing to upload.\n");
      return EXIT_ERROR;
    }
    if (opts.summary === true) {
      ctx.out(summary({ kind, parts }));
    } else {
      ctx.out(`${serialiseBody(kind, start)}\n`);
      parts.forEach((part, i) => {
        ctx.out(`${JSON.stringify({ of: parts.length, part: i + 1 })}\n${gunzipSync(part).toString("utf8")}`);
      });
    }
    return finish();
  } catch (err) {
    if (err instanceof UploadRefused) {
      ctx.err(`${refusalLine(err)}\n`);
      return EXIT_ERROR;
    }
    ctx.err(`codeplumb: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_ERROR;
  }
}

const CI_LINE = "Descriptions need a signed-in user. Run codeplumb team login.";

/**
 * `codeplumb upload --descriptions`: the model-written descriptions of this machine, nothing else. No graph is built, no
 * source is read, and the `team.upload.descriptions` switch stops it before any request.
 */
async function runDescriptionUpload(
  ctx: UploadContext,
  opts: UploadOptions,
  target: NonNullable<ReturnType<typeof resolveTeamTarget>>,
): Promise<number> {
  const json = opts.json === true;
  const token = target.token;
  const scrub = (text: string): string => (token === null ? text : text.split(token).join("***"));
  // Under --json every exit but a usage error prints exactly one object (spec section 11).
  const emit = (body: Record<string, unknown>): void => {
    if (json) ctx.out(`${JSON.stringify(body)}\n`);
  };
  let sent = 0;
  let stored = 0;
  const failed = (text: string): number => {
    const line = scrub(text);
    emit({ status: "failed", sent, stored, error: line });
    ctx.err(`${line}\n`);
    return EXIT_ERROR;
  };
  const skipped = (reason: string, text: string): number => {
    emit({ status: "skipped", sent: 0, stored: 0, reason });
    if (!json) ctx.out(`${text}\n`);
    return EXIT_OK;
  };
  const enabled = target.config.team?.upload?.descriptions === true;
  if (!enabled) {
    return skipped("switched off", "Description upload is switched off (team.upload.descriptions).");
  }
  if (token === null) return failed("No token. Set CODEPLUMB_TOKEN, or run codeplumb team login.");
  if (token.startsWith("gct_")) return failed(CI_LINE);
  try {
    const client = teamClient(ctx.paths, target.config, {
      env: ctx.env,
      server: target.server,
      org: target.org,
      token,
      timeoutMs: REQUEST_TIMEOUT_MS,
      ...(ctx.fetch === undefined ? {} : { fetch: ctx.fetch }),
    });
    resetStaleStore(ctx.paths);
    ensureDataDir(ctx.paths);
    const store = openStore(ctx.paths.dbPath, { overlayPath: ctx.paths.overlayPath, repo: ctx.paths.repo });
    try {
      const count = (
        store.db
          .prepare("SELECT COUNT(*) AS n FROM descriptions WHERE provenance = 'model' AND model IS NOT NULL")
          .get() as { n: number }
      ).n;
      if (count === 0) {
        return skipped("nothing to send", "No descriptions written on this machine; nothing uploaded.");
      }
      if (!json) ctx.out(`Uploading ${count} descriptions for ${ctx.paths.repo}...\n`);
      const result = await uploadDescriptions(store, client, ctx.paths.repo, {
        enabled,
        serialise: (payload) => serialiseBody("descriptions", payload),
        onBatch: (s, st) => {
          sent = s;
          stored = st;
        },
      });
      if (result.skipped > 0) {
        ctx.err(`${result.skipped} descriptions do not fit the wire format and were not sent.\n`);
      }
      if (!json) ctx.out(`stored ${result.stored} new\n`);
      emit({ status: "done", sent: result.sent, stored: result.stored });
      return EXIT_OK;
    } finally {
      store.close();
    }
  } catch (err) {
    if (err instanceof UploadRefused) return failed(refusalLine(err));
    if (err instanceof CodePlumbError) {
      if (err.code === "team_forbidden") return failed(CI_LINE);
      if (err.answer?.status === 404) return failed("The server does not accept descriptions.");
      const code = failed(describeFailure(err));
      return refusedByServer(err) ? EXIT_REFUSED : code;
    }
    return failed(`codeplumb: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A 40-character sha as given, or the commit a ref names here. */
function resolveSha(root: string, ref: string): string | undefined {
  if (SHA_RE.test(ref)) return ref;
  const sha = git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  return sha !== undefined && SHA_RE.test(sha) ? sha : undefined;
}

/** Sends every part, at most 4 at a time; a part answered 5xx or not at all is sent again up to 3 times. */
async function sendParts(
  client: ReturnType<typeof teamClient>,
  uploadId: string,
  parts: readonly Uint8Array[],
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failure: unknown;
  const sendOne = async (index: number): Promise<void> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await client.putPart(uploadId, index + 1, parts[index] as Uint8Array, parts.length);
        return;
      } catch (err) {
        if (!retriable(err) || attempt >= MAX_RETRIES) throw err;
        await sleep(250 * (attempt + 1));
      }
    }
  };
  const worker = async (): Promise<void> => {
    while (failure === undefined) {
      const index = next;
      next += 1;
      if (index >= parts.length) return;
      try {
        await sendOne(index);
      } catch (err) {
        failure ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, parts.length) }, worker));
  if (failure !== undefined) throw failure;
}

export function registerUpload(program: Command): void {
  program
    .command("upload")
    .description(
      "Send the graph of main, or the change set of a pull request or a pushed branch, to the team server; --close tells it the pull request is closed or the branch deleted",
    )
    .option(
      "--branch [name]",
      "upload the change set of a pushed branch that has no pull request (default: the current branch); with --close, close it",
    )
    .option("--pr <n>", "upload the change set of this pull request")
    .option("--base <sha>", "the pull request's base commit")
    .option("--head <sha>", "the pull request's head commit")
    .option("--owner <login>", "the pull request's author (env CODEPLUMB_PR_OWNER)")
    .option("--head-ref <name>", "the pull request's head branch (env CODEPLUMB_PR_HEAD_REF)")
    .option(
      "--base-branch <name>",
      "the branch it targets (env CODEPLUMB_PR_BASE_BRANCH); with --branch, the default branch",
    )
    .option("--title <text>", "the pull request's title (env CODEPLUMB_PR_TITLE)")
    .option("--created-at <iso>", "when the pull request was opened (env CODEPLUMB_PR_CREATED_AT)")
    .option(
      "--close",
      "tell the server the pull request is closed (needs --pr and --head), or with --branch that the branch is deleted",
    )
    .option("--merged", "with --close: the pull request was merged")
    .option(
      "--descriptions",
      "send the descriptions written on this machine to the organization (not with --pr or --close)",
    )
    .option(
      "--collisions <file>",
      "with --pr: also send the collisions in this file (the Action's comment step writes it); only to a server that takes them",
    )
    .option(
      "--counts <file>",
      "with --pr: also send the gate's counts built from this JSON report (the Action's gate step writes it); only to a server that takes them",
    )
    .option("--force-main", "upload this checkout as main even when it is not on the default branch")
    .option("--rule-uses", "with a main upload, also send the uses of each forbid rule")
    .option("--dry-run", "print exactly what would be sent and send nothing (needs no server or token)")
    .option("--summary", "with --dry-run: print counts and sizes per field instead of the body")
    .option("--timeout <s>", `seconds to wait for the server to finish (default ${DEFAULT_TIMEOUT_S})`)
    .option("--json", "print one JSON object instead of lines")
    .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : EXIT_USAGE))
    .action(async (opts: UploadOptions) => {
      try {
        process.exitCode = await runUpload(
          {
            paths: resolveCliPaths({}),
            env: process.env,
            out: writeStdout,
            err: (text) => process.stderr.write(text),
          },
          opts,
        );
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
