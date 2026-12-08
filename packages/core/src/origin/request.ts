import type { CodePlumbPaths } from "../paths/index.js";
import { reviewDiff, reviewWorkingTree } from "../review/diff.js";
import { reviewImpact } from "../review/impact.js";
import type { Store } from "../store/index.js";
import type { OriginInput } from "./gather.js";
import { OriginError } from "./git.js";
import { findPullRequestMerge, isShallowClone } from "./prfind.js";
import { plainText } from "./render.js";

const TITLE_MAX = 200;

/** What a person asked to trace: a range, a pull request, or the uncommitted work in the working tree. */
export type OriginRequest =
  | { form: "range"; base: string; head: string }
  | { form: "pr"; pr: number; base?: string; head?: string; title?: string }
  | { form: "working" };

export interface OriginRequestOptions {
  cliVersion: string;
  /** The time the history phase may take, in seconds. */
  maxSeconds?: number;
  /** The checkout is a merge of the fix head (CI), so `HEAD` need not be the fix head. */
  headIsCheckout?: boolean;
  /** How messages name the two refs a caller can give instead (`--base and --head` on a command line). */
  refNames?: string;
}

/** One line naming the problem and the next step, for each way the report can fail. */
export function originErrorMessage(err: OriginError): string {
  const detail = plainText(err.message);
  switch (err.code) {
    case "shallow_clone":
      return "bug origin needs the full git history: run git fetch --unshallow (in CI, set fetch-depth: 0)";
    case "stale_index":
      return "the index is not at HEAD: run codeplumb heal, then try again";
    case "head_mismatch":
      return `${detail}; check out the fix head, or pass --head-is-checkout when the checkout is a merge of it`;
    case "git_too_old":
      return `bug origin needs git 2.30 or newer: upgrade git (${detail})`;
    case "unsupported_object_format":
      return "bug origin supports repositories that use SHA-1 object names only";
    case "git_output_too_large":
      return `git printed more output than bug origin reads: try a smaller range (${detail})`;
    case "git_timeout":
      return `a git call timed out: try again, or give --max-seconds more time (${detail})`;
    case "bad_ref":
      return `${detail}; check the range, the commit names and --pr`;
    case "git_failed":
      return `${detail}; run the same git command by hand to see why it failed`;
    case "pr_not_found":
      return detail;
  }
}

/**
 * Turns a request into the input of `buildOriginReport`: finds the commits of a pull request in this clone's history,
 * picks the base and head, and counts the consumers of what the fix changed (context). Throws `OriginError` for a
 * shallow clone and for a pull request that is not in the history. `notes` holds lines a caller may show (for example
 * that several commits carry the same pull request number). The store must be open and at `HEAD`.
 */
export async function resolveOriginRequest(
  paths: CodePlumbPaths,
  store: Store,
  request: OriginRequest,
  opts: OriginRequestOptions,
): Promise<{ input: OriginInput; notes: string[] }> {
  if (await isShallowClone(paths.root)) throw new OriginError("shallow_clone", "");
  const notes: string[] = [];
  const refNames = opts.refNames ?? "a base and a head";
  let refs: { base: string; head: string | null };
  let fix: OriginInput["fix"];
  if (request.form === "range") {
    refs = { base: request.base, head: request.head };
    fix = { kind: "range", pr: null, untrusted_title: null };
  } else if (request.form === "working") {
    refs = { base: "HEAD", head: null };
    fix = { kind: "working", pr: null, untrusted_title: null };
  } else if (request.base !== undefined && request.head !== undefined) {
    refs = { base: request.base, head: request.head };
    fix = {
      kind: "pr",
      pr: request.pr,
      untrusted_title: request.title === undefined ? null : request.title.slice(0, TITLE_MAX),
    };
  } else {
    const n = request.pr;
    const found = await findPullRequestMerge(paths.root, n);
    if (found === undefined)
      throw new OriginError(
        "pr_not_found",
        `pull request ${n} is not in this clone's history; pass a range or ${refNames}`,
      );
    if (found.matches > 1)
      notes.push(
        `${found.matches} commits carry #${n}; using ${found.sha.slice(0, 7)} (the newest on the first-parent line of HEAD); pass ${refNames} to pick another`,
      );
    refs = { base: `${found.sha}^1`, head: found.sha };
    fix = { kind: "pr", pr: n, untrusted_title: (request.title ?? found.title).slice(0, TITLE_MAX) };
  }

  // The consumers of what the fix changed, as context. A failure here is left to `buildOriginReport`, which names it
  // (a bad ref) with its own error.
  let context: { direct: number; potential: number } | null = null;
  try {
    const diff =
      refs.head === null
        ? await reviewWorkingTree(paths, refs.base)
        : await reviewDiff(paths, refs.base, refs.head);
    const impact = await reviewImpact(paths, store, diff);
    const at = (h: number): number => impact.callersByHop.find((c) => c.hop === h)?.ids.length ?? 0;
    context = { direct: at(1), potential: at(2) + at(3) };
  } catch {
    context = null;
  }

  const input: OriginInput = {
    paths,
    store,
    base: refs.base,
    head: refs.head,
    ...(opts.headIsCheckout === true ? { headIsCheckout: true } : {}),
    fix,
    cliVersion: opts.cliVersion,
    ...(opts.maxSeconds === undefined ? {} : { maxSeconds: opts.maxSeconds }),
    context,
  };
  return { input, notes };
}
