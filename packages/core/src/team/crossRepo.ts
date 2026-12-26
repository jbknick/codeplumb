import {
  type CrossRepoKey,
  type CrossRepoMatch,
  type EndpointRecord,
  LIMITS,
  readCrossRepoMatches,
  supports,
} from "@codeplumb/protocol";
import { loadConfig } from "../config/index.js";
import { teamCrossRepoOn } from "../config/team.js";
import { CodePlumbError } from "../errors.js";
import { fileId } from "../ids.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { reviewWorkingTree } from "../review/diff.js";
import type { Store } from "../store/index.js";
import { currentBaseBranch, mergeBase } from "./branches.js";
import { readChangeSetsFull, type TeamCache } from "./cache.js";
import type { ChangesAnswer } from "./changes.js";
import { type TeamClient, teamClient } from "./client.js";
import { buildEndpointRecords } from "./endpoints.js";
import { resolveTeamTarget } from "./resolve.js";
import { untrustedText } from "./untrusted.js";
import { inRepo } from "./upload.js";

// Callers in other repositories (spec section 20, "Endpoint records and the cross-repo lookup"): which endpoints this
// repository's change set serves or calls, asked of the team server as keys, and what the matches say. The answer is
// untrusted: it is read with `readCrossRepoMatches`, folded here, and every name in it is cleaned or shown in a code
// span by whoever prints it. Nothing here prints, and a lookup that fails throws one error for the caller to log.

/** What the other repositories do with an endpoint of this one: they call it, or they serve it. */
export type CrossRepoRole = "calls" | "serves";

/**
 * One line of the answer. `role` is what the OTHER repository does: `calls` for an endpoint this repository serves,
 * `serves` for one it calls. `possible` is true when no match behind the line is certain (the other repository's call
 * has an unread base URL, or this repository's own call has).
 *
 * Two forms. Named (the readers are the asking repository's own): `repo`, `main` (its main holds the record) and `prs`
 * (open pull requests that change it, ascending). A `serves` line is kept only when a pull request changes the
 * endpoint. Counted (anyone else may read it): `repos` only, never a name or a number.
 */
export interface CrossRepoFinding {
  role: CrossRepoRole;
  method: string;
  /** `/users/{}`: the key's segments joined; never a host, a query string or a parameter name. */
  path: string;
  possible: boolean;
  repo?: string;
  main?: boolean;
  prs?: number[];
  repos?: number;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const keyText = (k: CrossRepoKey): string => JSON.stringify([k.side, k.method, k.segs]);

/**
 * The keys of one lookup: the records this repository uploads in a change set (the server answers nothing wider),
 * one per side, method and path, as `{ side, method, segs }` and nothing else. Only a record that counts as changed
 * gives a key: its symbol is in `changed` or, when it has no symbol, its file is. An unchanged route in a touched file
 * gives none, so an added or altered endpoint or call is asked about. What stays wide: a record with no symbol counts
 * by its file. What is missing: an endpoint the change removes has no record at the head and is not asked about
 * (that needs the records of the base). At most `LIMITS.cross_repo_keys`, then `serves` before `calls`, then by method and path. `possible[i]` is true when every record behind key `i` is a
 * call whose base URL was not read.
 */
export function crossRepoKeys(
  records: readonly EndpointRecord[],
  changed: ReadonlySet<string>,
): { keys: CrossRepoKey[]; possible: boolean[] } {
  const found = new Map<string, { key: CrossRepoKey; changed: boolean; possible: boolean }>();
  for (const r of records) {
    const key: CrossRepoKey = { side: r.side, method: r.method, segs: r.segs };
    const id = keyText(key);
    if (!(r.symbol_id !== null ? changed.has(r.symbol_id) : changed.has(r.file_id))) continue;
    const known = found.get(id);
    found.set(id, {
      key,
      changed: true,
      possible: (known?.possible ?? true) && r.base_unread === true,
    });
  }
  const sorted = [...found.values()].sort(
    (a, b) =>
      Number(b.changed) - Number(a.changed) ||
      Number(a.key.side === "calls") - Number(b.key.side === "calls") ||
      cmp(keyText(a.key), keyText(b.key)),
  );
  const top = sorted.slice(0, LIMITS.cross_repo_keys);
  return { keys: top.map((t) => t.key), possible: top.map((t) => t.possible) };
}

/**
 * What the matches say. A match of the asking repository itself, a match on the wrong side and a duplicate are
 * dropped. A certain and a possible match for the same repository and key collapse to the certain one. In the named
 * form (`names`) there is one finding per key and repository; in the counted form one per key and certainty, with the
 * number of repositories. Order follows the keys, then the repository name.
 */
export function foldCrossRepo(
  matches: readonly CrossRepoMatch[],
  keys: readonly CrossRepoKey[],
  possible: readonly boolean[],
  opts: { repo: string; names: boolean },
): CrossRepoFinding[] {
  const self = opts.repo.toLowerCase();
  // key index -> repo -> what is known
  const byKey = new Map<number, Map<string, { certain: boolean; main: boolean; prs: Set<number> }>>();
  for (const m of matches) {
    const key = keys[m.key];
    if (key === undefined || m.role === key.side || m.repo.toLowerCase() === self) continue;
    const repos = byKey.get(m.key) ?? new Map();
    const seen = repos.get(m.repo) ?? { certain: false, main: false, prs: new Set<number>() };
    if (possible[m.key] !== true && m.base_unread !== true) seen.certain = true;
    if (m.pr === null) seen.main = true;
    else seen.prs.add(m.pr);
    repos.set(m.repo, seen);
    byKey.set(m.key, repos);
  }
  const out: CrossRepoFinding[] = [];
  for (const index of [...byKey.keys()].sort((a, b) => a - b)) {
    const key = keys[index] as CrossRepoKey;
    const role: CrossRepoRole = key.side === "serves" ? "calls" : "serves";
    const path = `/${key.segs.join("/")}`;
    const repos = [...(byKey.get(index) ?? [])]
      // A `serves` line is about a changed endpoint: only a repository with an open pull request on it counts.
      .filter(([, seen]) => role === "calls" || seen.prs.size > 0)
      .sort((a, b) => cmp(a[0], b[0]));
    if (opts.names) {
      for (const [repo, seen] of repos) {
        out.push({
          role,
          method: key.method,
          path,
          possible: !seen.certain,
          repo,
          main: seen.main,
          prs: [...seen.prs].sort((a, b) => a - b),
        });
      }
      continue;
    }
    for (const certain of [true, false]) {
      const n = repos.filter(([, seen]) => seen.certain === certain).length;
      if (n > 0) out.push({ role, method: key.method, path, possible: !certain, repos: n });
    }
  }
  return out;
}

/** One line a failed lookup logs: a fixed phrase for the kind of failure, never the token or any text of the answer. */
export function crossRepoReason(err: unknown): string {
  if (!(err instanceof CodePlumbError)) return "the answer could not be read";
  const status = err.answer?.status;
  if (err.code === "team_unauthorized") return "the token was not accepted (401)";
  if (err.code === "team_forbidden") return "the request was refused (403)";
  if (err.code === "team_unreachable") return "the server could not be reached in time";
  if (err.code === "team_protocol") return "the server does not speak this protocol version";
  if (err.code === "team_config") return "no team is set up";
  if (status === 404) return "the lookup was not found (404)";
  if (status === 413) return "the request was too large (413)";
  if (status === 429) return "too many requests (429)";
  if (status !== undefined && status >= 500) return `the server failed (${status})`;
  return "the answer was too large or not valid";
}

/** Whether the server the client talks to speaks protocol 7 (call `client.ready()` first). */
export function crossRepoSupported(client: TeamClient): boolean {
  const max = client.serverProtocol();
  return supports(max, "endpoints") && supports(max, "POST /v1/cross-repo");
}

/**
 * Asks the server which other repositories call or serve the keys; the caller has checked `crossRepoSupported`.
 * Returns `[]` with no key. Throws a `CodePlumbError`, or any error of a malformed answer,
 * for every failure: the caller logs `crossRepoReason(err)` and shows nothing.
 */
export async function lookupCrossRepo(
  client: TeamClient,
  input: { repo: string; keys: readonly CrossRepoKey[]; possible: readonly boolean[]; names: boolean },
): Promise<CrossRepoFinding[]> {
  if (input.keys.length === 0) return [];
  const answer = await client.crossRepo({ repo: input.repo, keys: input.keys });
  const matches = readCrossRepoMatches(answer, input.keys.length);
  return foldCrossRepo(matches, input.keys, input.possible, { repo: input.repo, names: input.names });
}

/**
 * The endpoint records of the files this checkout's branch changes since it left `baseBranch` (the committed changes
 * and the tracked files edited since), built by `buildEndpointRecords` from the local index, which is the builder an
 * upload uses. Null when the branch has no merge base. `changed` holds the ids of the changed symbols (added, altered or removed, from `reviewWorkingTree`) and of the touched files.
 */
export async function ownEndpointRecords(
  store: Store,
  paths: CodePlumbPaths,
  baseBranch: string,
): Promise<{ records: EndpointRecord[]; changed: Set<string> } | null> {
  const base = mergeBase(paths.root, baseBranch, "HEAD");
  if (base === null) return null;
  // The changed symbols come from parsing the touched files on both sides, as the change set does: no index pass.
  const diff = await reviewWorkingTree(paths, base);
  const touched = diff.files.map((f) => fileId(paths.repo, f.path));
  const found = buildEndpointRecords(
    store.effectiveAdapterNodesOfFiles(touched),
    store.effectiveEdgesOfFiles(touched).filter((e) => inRepo(e.src, paths.repo)),
    { name: "endpoint_records_change_set" },
  );
  return { records: found.records, changed: new Set([...diff.changes.map((c) => c.id), ...touched]) };
}

/**
 * The lines `codeplumb changes` prints for the findings, as plain text for a terminal (the names are cleaned with
 * `untrustedText`). An empty list gives no lines.
 */
export function crossRepoText(findings: readonly CrossRepoFinding[]): string[] {
  const lines: string[] = [];
  const clean = (s: string): string => untrustedText(s, 200);
  const named = (f: CrossRepoFinding): string => {
    const method = f.method === "*" ? "ANY" : f.method;
    const what = `${method} ${clean(f.path)}`;
    const repo = clean(f.repo ?? "");
    const prs = (f.prs ?? []).map((n) => `${repo}#${n}`);
    const refs = prs.join(", ");
    if (f.role === "calls") {
      const verb = f.possible ? "may be called by" : "is called by";
      if (f.main !== true) return `${what} ${verb} ${refs}.`;
      return `${what} ${verb} ${repo}.${prs.length > 0 ? ` ${refs} also ${prs.length === 1 ? "changes" : "change"} that call.` : ""}`;
    }
    const verb = f.possible ? "may be served by" : "is served by";
    if (f.main !== true) return `${what} ${f.possible ? "may be changed by" : "is changed by"} ${refs}.`;
    return `${what} ${verb} ${repo}. ${refs} ${prs.length === 1 ? "changes" : "change"} it.`;
  };
  const counted = (f: CrossRepoFinding): string => {
    const method = f.method === "*" ? "ANY" : f.method;
    const n = f.repos ?? 0;
    const others = `${n} other ${n === 1 ? "repository" : "repositories"}`;
    if (f.role === "calls")
      return `${method} ${clean(f.path)} ${f.possible ? "may be called" : "is called"} from ${others}.`;
    return `${method} ${clean(f.path)} ${f.possible ? "may be changed" : "is changed"} in ${others}.`;
  };
  const line = (f: CrossRepoFinding): string => (f.repo === undefined ? counted(f) : named(f));
  for (const [role, title] of [
    ["calls", "Callers in other repositories"],
    ["serves", "Endpoints changed in other repositories"],
  ] as const) {
    const mine = findings.filter((f) => f.role === role);
    if (mine.length === 0) continue;
    if (lines.length > 0) lines.push("");
    lines.push(`${title} (${mine.length}):`, ...mine.map((f) => `- ${line(f)}`));
  }
  return lines;
}

/** The time `codeplumb changes` and `codeplumb_changes` give the one lookup, handshake included. */
export const CHANGES_LOOKUP_MS = 3000;

/**
 * Fills `cross_repo` of the answer for the checked-out branch's own change (no target): one lookup, 3 seconds in all,
 * of the endpoints in the files the branch changes. It is the one network call of `codeplumb changes` and
 * `codeplumb_changes`, made only when a team is linked with a token and the server speaks protocol 7. The reader is the
 * signed-in user on their own machine, and the server answers a user token only for repositories that user may see, so
 * the findings are named (`names: true`). Any failure (a timeout, a refusal, a bad answer, no merge base) leaves the
 * list empty and never changes anything else; `log` gets one plain line for it.
 */
export async function addCrossRepo<T extends ChangesAnswer>(
  answer: T,
  o: {
    paths: CodePlumbPaths;
    store: Store;
    cache: TeamCache;
    env?: NodeJS.ProcessEnv;
    fetch?: typeof fetch;
    timeoutMs?: number;
    log?: (line: string) => void;
  },
): Promise<T> {
  const timeoutMs = o.timeoutMs ?? CHANGES_LOOKUP_MS;
  const env = o.env ?? process.env;
  let timer: NodeJS.Timeout | undefined;
  try {
    const config = loadConfig(o.paths);
    if (!teamCrossRepoOn(config, env)) return answer;
    const target = resolveTeamTarget(o.paths, config, env);
    if (target === null || target.token === null) return answer;
    const baseBranch = currentBaseBranch(o.paths.root, readChangeSetsFull(o.cache));
    if (baseBranch === null) return answer;
    // One signal for the handshake and the lookup: when the time is up both requests end, and none keeps the process alive.
    const abort = new AbortController();
    const client = teamClient(o.paths, target.config, {
      env,
      timeoutMs,
      signal: abort.signal,
      ...(o.fetch === undefined ? {} : { fetch: o.fetch }),
    });
    const work = (async (): Promise<CrossRepoFinding[]> => {
      await client.ready();
      if (!crossRepoSupported(client)) return [];
      const own = await ownEndpointRecords(o.store, o.paths, baseBranch);
      if (own === null) return [];
      const { keys, possible } = crossRepoKeys(own.records, own.changed);
      return lookupCrossRepo(client, { repo: o.paths.repo, keys, possible, names: true });
    })();
    work.catch(() => undefined);
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new CodePlumbError("team_unreachable", "timed out"));
      }, timeoutMs);
    });
    return { ...answer, cross_repo: await Promise.race([work, deadline]) };
  } catch (err) {
    o.log?.(`cross-repo lookup unavailable: ${crossRepoReason(err)}`);
    return answer;
  } finally {
    clearTimeout(timer);
  }
}
