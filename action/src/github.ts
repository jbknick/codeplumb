// The GitHub REST calls of the Action (issue #282): find the earlier CodePlumb comment on a pull request by its hidden
// marker and update it, otherwise create one. Only `fetch`, no client library. A token that cannot comment (a pull
// request from a fork gets a read-only token) is a result, `skipped`, never a thrown error.
import { MARKER } from "./comment.js";
import { permissionHint } from "./token.js";

export interface GithubTarget {
  /** `GITHUB_API_URL`, for example `https://api.github.com`. */
  apiUrl: string;
  token: string;
  /** `owner/name`. */
  repo: string;
  /** The pull request number (its comments are issue comments). */
  pr: number;
}

export interface GithubClientOptions {
  fetch?: typeof fetch;
  /** Waits between retries of a server error; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
  /** Called with the headers of every answer (the token check reads `x-oauth-scopes` from the first one). */
  onHeaders?: (headers: Headers) => void;
}

export type CommentResult =
  | { action: "created" | "updated"; id: number; url: string }
  | { action: "skipped"; reason: string };

interface ApiComment {
  id: number;
  body?: string | null;
  html_url?: string;
}

/** A pull request has at most this many comment pages read (100 per page). */
const MAX_PAGES = 50;
const RETRIES = 2;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The `x-accepted-github-permissions` header of the answer, when GitHub sent one. */
    readonly permissions = "",
    /** A 429, or a 403 that says the request limit is used up, in a header or in its message. */
    readonly rateLimited = false,
  ) {
    super(message);
  }
}

/** HTTP statuses that mean "this token may not do that here": the comment goes to the job summary instead. */
export const REFUSED = new Set([401, 403, 404]);

export function describe(status: number, text: string): string {
  let msg = text.trim();
  try {
    const parsed = JSON.parse(text) as { message?: unknown };
    if (typeof parsed.message === "string") msg = parsed.message;
  } catch {
    // not JSON; keep the text
  }
  return `HTTP ${status}${msg ? ` ${msg.slice(0, 200)}` : ""}`;
}

/**
 * One GitHub REST call, shared by the comment and the check run: the same headers, and two retries (after 500 ms and
 * 1 s) on a 5xx answer. A status that is not 2xx after that throws an `ApiError`.
 */
export async function githubRequest(
  doFetch: typeof fetch,
  sleep: (ms: number) => Promise<void>,
  token: string,
  method: string,
  url: string,
  body?: unknown,
  onHeaders?: (headers: Headers) => void,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await doFetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "codeplumb-action",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    onHeaders?.(res.headers);
    if (res.status >= 500 && attempt < RETRIES) {
      await res.arrayBuffer().catch(() => undefined);
      await sleep(500 * 2 ** attempt);
      continue;
    }
    if (!res.ok) {
      const accepted = res.headers.get("x-accepted-github-permissions") ?? "";
      const hint = res.status === 401 || res.status === 403 ? permissionHint(accepted) : undefined;
      const text = await res.text().catch(() => "");
      throw new ApiError(
        res.status,
        `${describe(res.status, text)}${hint ? `; ${hint}` : ""}`,
        accepted,
        res.status === 429 ||
          (res.status === 403 &&
            (res.headers.get("x-ratelimit-remaining") === "0" ||
              res.headers.has("retry-after") ||
              /rate limit/i.test(text))),
      );
    }
    return res;
  }
}

export class GithubComments {
  private readonly doFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onHeaders: ((headers: Headers) => void) | undefined;

  constructor(
    private readonly target: GithubTarget,
    opts: GithubClientOptions = {},
  ) {
    this.doFetch = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.onHeaders = opts.onHeaders;
  }

  private url(path: string): string {
    return `${this.target.apiUrl.replace(/\/+$/, "")}/repos/${this.target.repo}${path}`;
  }

  private request(method: string, url: string, body?: unknown): Promise<Response> {
    return githubRequest(this.doFetch, this.sleep, this.target.token, method, url, body, this.onHeaders);
  }

  /** The earliest comment of this pull request whose body starts with the marker, following `Link: rel="next"`. */
  async findExisting(): Promise<ApiComment | undefined> {
    let url: string | undefined = this.url(`/issues/${this.target.pr}/comments?per_page=100`);
    for (let page = 0; url !== undefined && page < MAX_PAGES; page++) {
      const res = await this.request("GET", url);
      const comments = (await res.json()) as ApiComment[];
      const hit = comments.find((c) => typeof c.body === "string" && c.body.startsWith(MARKER));
      if (hit) return hit;
      url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
    }
    return undefined;
  }

  /**
   * Updates the earlier CodePlumb comment in place, or creates the first one. Never throws for a refused token or a
   * failing API: it returns `skipped` with the reason, and the caller writes the body to the job summary.
   */
  async upsert(body: string): Promise<CommentResult> {
    try {
      const existing = await this.findExisting();
      if (existing) {
        try {
          const res = await this.request("PATCH", this.url(`/issues/comments/${existing.id}`), { body });
          const c = (await res.json()) as ApiComment;
          return { action: "updated", id: c.id, url: c.html_url ?? existing.html_url ?? "" };
        } catch (err) {
          // A comment that is gone, or that this token may not edit (a look-alike by someone else): make our own.
          if (!(err instanceof ApiError) || !REFUSED.has(err.status)) throw err;
        }
      }
      const res = await this.request("POST", this.url(`/issues/${this.target.pr}/comments`), { body });
      const c = (await res.json()) as ApiComment;
      return { action: "created", id: c.id, url: c.html_url ?? "" };
    } catch (err) {
      if (err instanceof ApiError) {
        return {
          action: "skipped",
          reason: REFUSED.has(err.status) ? `the token cannot comment (${err.message})` : err.message,
        };
      }
      return { action: "skipped", reason: err instanceof Error ? err.message : String(err) };
    }
  }
}

/** What the origin lookup needs to know about a pull request: its title, its labels and the issues it closes. */
export interface PullFacts {
  title: string;
  labels: string[];
  /** At most `CLOSING_ISSUES` issues, each with the names of its labels. */
  closes: { labels: string[] }[];
}

/** The most issues a pull request is asked for as the ones it closes. */
export const CLOSING_ISSUES = 10;
/** The most labels read from the pull request and from each issue. */
const LABELS_READ = 100;

const PULL_FACTS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      title
      labels(first: ${LABELS_READ}) { nodes { name } }
      closingIssuesReferences(first: ${CLOSING_ISSUES}) { nodes { labels(first: ${LABELS_READ}) { nodes { name } } } }
    }
  }
}`;

/**
 * The GraphQL endpoint: `GITHUB_GRAPHQL_URL` when the runner sets it, else derived from `GITHUB_API_URL` (`<api>/graphql`
 * on github.com; `<host>/api/graphql` for a server whose REST root is `<host>/api/v3`).
 */
export function graphqlUrl(env: NodeJS.ProcessEnv): string {
  const set = (env.GITHUB_GRAPHQL_URL ?? "").trim();
  if (set !== "") return set;
  const api = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  return api.endsWith("/api/v3") ? `${api.slice(0, -"/v3".length)}/graphql` : `${api}/graphql`;
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** The label names of a `labels { nodes { name } }` answer; a node that is not a name is skipped. */
function labelNames(labels: unknown): string[] {
  const nodes = record(labels)?.nodes;
  if (!Array.isArray(nodes)) return [];
  const names: string[] = [];
  for (const n of nodes) {
    const name = record(n)?.name;
    if (typeof name === "string") names.push(name);
  }
  return names;
}

/**
 * Reads a pull request's title, labels and closing issues (with their labels) through the GraphQL API with the
 * workflow's token. Read only. Throws an `ApiError` or an `Error` with a plain reason when the answer is not usable
 * (a refused token, no pull request in the answer); the caller decides what that means. A GraphQL error beside a pull
 * request (a token that cannot read issues) leaves the closing issues empty and the rest in place.
 */
export async function fetchPullFacts(
  target: { graphqlUrl: string; token: string; repo: string; pr: number },
  opts: GithubClientOptions = {},
): Promise<PullFacts> {
  const [owner, name, ...extra] = target.repo.split("/");
  if (!owner || !name || extra.length > 0) throw new Error("the repository is not owner/name");
  const res = await githubRequest(
    opts.fetch ?? fetch,
    opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    target.token,
    "POST",
    target.graphqlUrl,
    { query: PULL_FACTS_QUERY, variables: { owner, name, number: target.pr } },
    opts.onHeaders,
  );
  let answer: unknown;
  try {
    answer = await res.json();
  } catch {
    throw new Error("the GraphQL answer was not JSON");
  }
  const top = record(answer);
  const pull = record(record(record(top?.data)?.repository)?.pullRequest);
  if (pull === undefined) {
    // A token that cannot read issues gets an error for them but still the pull request's own fields, which are used.
    const first = Array.isArray(top?.errors) ? record(top.errors[0])?.message : undefined;
    throw new Error(
      `the GraphQL answer has no pull request${typeof first === "string" ? `: ${first.slice(0, 200)}` : ""}`,
    );
  }
  const issues = record(pull.closingIssuesReferences)?.nodes;
  return {
    title: typeof pull.title === "string" ? pull.title : "",
    labels: labelNames(pull.labels),
    closes: Array.isArray(issues)
      ? issues.slice(0, CLOSING_ISSUES).flatMap((i) => {
          const issue = record(i);
          return issue === undefined ? [] : [{ labels: labelNames(issue.labels) }];
        })
      : [],
  };
}
