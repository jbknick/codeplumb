// A fake GitHub API on node:http for the Action's tests and for scripts/action-e2e.ts: the pull request comment, check
// run (also by commit), review, pull request list and pull request file endpoints. Nothing here makes a real network call; it listens on 127.0.0.1 only.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeComment {
  id: number;
  body: string;
  user: { login: string };
  html_url: string;
}

export interface FakeAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: string;
  title: string;
  message: string;
}

export interface FakeCheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string;
  output: { title: string; summary: string };
  /** Appended on every PATCH. */
  annotations: FakeAnnotation[];
  html_url: string;
}

export interface FakeReview {
  id: number;
  user: { login: string } | null;
  state: string;
  commit_id: string;
  submitted_at: string;
}

export interface FakeCall {
  method: string;
  path: string;
  status: number;
}

export interface FakePull {
  number: number;
  user?: { login: string; type: string } | null;
  files?: { filename: string; previous_filename?: string }[];
  /** Listed as `head` and `base` when given (the landing order step reads the sha and the repositories). */
  head?: { sha: string; repo: { full_name: string } | null };
  base?: { ref?: string; repo: { full_name: string } };
  draft?: boolean;
  updated_at?: string;
  /** Answered by the single pull request read; `open` when absent. */
  state?: "open" | "closed";
}

export interface FakeGithubOptions {
  /** Comments already on the pull request, oldest first. */
  comments?: { body: string; login?: string }[];
  /** Comments per page of the list; a `Link: rel="next"` header points at the next page. Default 100. */
  pageSize?: number;
  /** Answer every create and update with this status (403 is what a fork's read-only token gets). */
  refuseWrites?: number;
  /** Answer the list with this status. */
  refuseReads?: number;
  /** Fail this many writes with 502 before one succeeds. */
  failWrites?: number;
  /** Answer every check run create and update with this status, and header `x-accepted-github-permissions: checks=write`. */
  refuseChecks?: number;
  /** Reviews of the pull request, oldest first; ids and `submitted_at` are added in order. `pageSize` pages the list. */
  reviews?: { user: { login: string } | null; state: string; commit_id: string }[];
  /** Answer the reviews list with this status. */
  refuseReviews?: number;
  /**
   * Open pull requests of the base branch, most recently updated first, with the files the API lists for each. The
   * array is read on every request, so a test can close or push to one. `pageSize` pages the list.
   */
  pulls?: FakePull[];
  /** Pull requests the single read knows and the list leaves out. */
  otherPulls?: FakePull[];
  /** Answer a request with this status and headers instead; asked before anything else. */
  fail?: (
    method: string,
    path: string,
  ) => { status: number; headers?: Record<string, string>; message?: string } | undefined;
  /** Answer the pull request list with this status. */
  refusePulls?: number;
  /** Answer the file list of these pull requests with this status. */
  refuseFiles?: Record<number, number>;
  /** Sent as `x-ratelimit-remaining` on the pull request list and file answers. */
  rateLimitRemaining?: number;
  /**
   * What the GraphQL lookup of a pull request answers (title, labels, closing issues with their labels), by pull request
   * number. A number that is not here is answered with no pull request.
   */
  pullFacts?: Record<number, { title: string; labels: string[]; closes: { labels: string[] }[] }>;
  /** Answer every GraphQL request with this status. */
  refuseGraphql?: number;
  /** Answer every GraphQL request with status 200 and these `errors`, no data. */
  graphqlErrors?: { message: string }[];
  /** Answer the GraphQL requests with the pull request's own fields and an error for its closing issues, as a token that cannot read issues gets. */
  graphqlIssuesRefused?: boolean;
  token?: string;
  /** Sent as `x-oauth-scopes` on every answer, as GitHub does for a classic personal token. */
  scopes?: string;
}

export interface FakeGithub {
  url: string;
  comments: FakeComment[];
  reviews: FakeReview[];
  checkRuns: FakeCheckRun[];
  calls: FakeCall[];
  /** The query string of each pull request list and file request. */
  pullQueries: string[];
  /** The variables of each GraphQL request, in order. */
  graphql: { owner: string; name: string; number: number }[];
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export async function startFakeGithub(opts: FakeGithubOptions = {}): Promise<FakeGithub> {
  const token = opts.token ?? "test-token";
  const pageSize = opts.pageSize ?? 100;
  let nextId = 1000;
  let failWrites = opts.failWrites ?? 0;
  const comments: FakeComment[] = [];
  const checkRuns: FakeCheckRun[] = [];
  const reviews: FakeReview[] = (opts.reviews ?? []).map((r, i) => ({
    id: 5000 + i,
    user: r.user,
    state: r.state,
    commit_id: r.commit_id,
    submitted_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  }));
  const calls: FakeCall[] = [];
  const pullQueries: string[] = [];
  const graphql: { owner: string; name: string; number: number }[] = [];
  let origin = "";
  const add = (body: string, login = "github-actions[bot]"): FakeComment => {
    const id = nextId++;
    const c = { id, body, user: { login }, html_url: `${origin}/pull/1#issuecomment-${id}` };
    comments.push(c);
    return c;
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, payload: unknown, headers: Record<string, string> = {}): void => {
      calls.push({ method: req.method ?? "", path: url.pathname, status });
      res.writeHead(status, {
        "content-type": "application/json",
        ...(opts.scopes !== undefined ? { "x-oauth-scopes": opts.scopes } : {}),
        ...headers,
      });
      res.end(JSON.stringify(payload));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { message: "Bad credentials" });
    const failed = opts.fail?.(req.method ?? "", url.pathname);
    if (failed) return send(failed.status, { message: failed.message ?? "Refused" }, failed.headers);
    const single = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(url.pathname);
    if (single && req.method === "GET") {
      const pull = [...(opts.pulls ?? []), ...(opts.otherPulls ?? [])].find(
        (p) => p.number === Number(single[3]),
      );
      if (!pull) return send(404, { message: "Not Found" });
      return send(200, { ...pull, state: pull.state ?? "open" });
    }
    const list = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/.exec(url.pathname);
    const one = /^\/repos\/([^/]+)\/([^/]+)\/issues\/comments\/(\d+)$/.exec(url.pathname);
    const body = req.method === "GET" ? "" : await readBody(req);
    if (url.pathname === "/graphql" && req.method === "POST") {
      let parsed: { variables?: { owner?: string; name?: string; number?: number } } = {};
      try {
        parsed = JSON.parse(body) as typeof parsed;
      } catch {
        return send(400, { message: "Problems parsing JSON" });
      }
      const v = parsed.variables ?? {};
      graphql.push({ owner: String(v.owner), name: String(v.name), number: Number(v.number) });
      if (opts.refuseGraphql)
        return send(opts.refuseGraphql, { message: "Resource not accessible by integration" });
      if (opts.graphqlErrors) return send(200, { errors: opts.graphqlErrors });
      const facts = opts.pullFacts?.[Number(v.number)];
      const labels = (names: string[]): unknown => ({ nodes: names.map((name) => ({ name })) });
      return send(200, {
        ...(opts.graphqlIssuesRefused
          ? { errors: [{ message: "Resource not accessible by integration" }] }
          : {}),
        data: {
          repository: {
            pullRequest:
              facts === undefined
                ? null
                : {
                    title: facts.title,
                    labels: labels(facts.labels),
                    closingIssuesReferences: opts.graphqlIssuesRefused
                      ? null
                      : { nodes: facts.closes.slice(0, 10).map((c) => ({ labels: labels(c.labels) })) },
                  },
          },
        },
      });
    }
    const runs = /^\/repos\/([^/]+)\/([^/]+)\/check-runs$/.exec(url.pathname);
    const oneRun = /^\/repos\/([^/]+)\/([^/]+)\/check-runs\/(\d+)$/.exec(url.pathname);
    if ((runs && req.method === "POST") || (oneRun && req.method === "PATCH")) {
      if (opts.refuseChecks) {
        return send(
          opts.refuseChecks,
          { message: "Resource not accessible by integration" },
          { "x-accepted-github-permissions": "checks=write" },
        );
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(body) as Record<string, unknown>;
      } catch {
        return send(422, { message: "Problems parsing JSON" });
      }
      const output = parsed.output as
        | { title?: unknown; summary?: unknown; annotations?: unknown }
        | undefined;
      const annotations = output?.annotations === undefined ? [] : output.annotations;
      if (!Array.isArray(annotations) || annotations.length > 50) {
        return send(422, { message: "Invalid request. Only 50 annotations are allowed per request." });
      }
      const fields = ["path", "start_line", "end_line", "annotation_level", "title", "message"] as const;
      for (const a of annotations as Record<string, unknown>[]) {
        if (typeof a !== "object" || a === null || fields.some((f) => a[f] === undefined || a[f] === "")) {
          return send(422, { message: "Invalid request. An annotation lacks a field." });
        }
      }
      if (typeof output?.title !== "string" || typeof output.summary !== "string") {
        return send(422, { message: "Invalid request. output needs a title and a summary." });
      }
      if (runs) {
        if (
          typeof parsed.name !== "string" ||
          typeof parsed.head_sha !== "string" ||
          typeof parsed.status !== "string" ||
          typeof parsed.conclusion !== "string"
        ) {
          return send(422, { message: "Invalid request. name, head_sha, status and conclusion are needed." });
        }
        const id = nextId++;
        const run: FakeCheckRun = {
          id,
          name: parsed.name,
          head_sha: parsed.head_sha,
          status: parsed.status,
          conclusion: parsed.conclusion,
          output: { title: output.title, summary: output.summary },
          annotations: [...(annotations as FakeAnnotation[])],
          html_url: `${origin}/runs/${id}`,
        };
        checkRuns.push(run);
        return send(201, run);
      }
      const found = checkRuns.find((r) => r.id === Number(oneRun?.[3]));
      if (!found) return send(404, { message: "Not Found" });
      if (typeof parsed.conclusion === "string") found.conclusion = parsed.conclusion;
      if (typeof parsed.status === "string") found.status = parsed.status;
      found.output = { title: output.title, summary: output.summary };
      found.annotations.push(...(annotations as FakeAnnotation[]));
      return send(200, found);
    }
    if (req.method !== "GET") {
      if (opts.refuseWrites) {
        return send(
          opts.refuseWrites,
          { message: "Resource not accessible by integration" },
          { "x-accepted-github-permissions": "pull_requests=write" },
        );
      }
      if (failWrites > 0) {
        failWrites--;
        return send(502, { message: "Bad Gateway" });
      }
    }
    const commitRuns = /^\/repos\/([^/]+)\/([^/]+)\/commits\/([0-9a-f]+)\/check-runs$/.exec(url.pathname);
    if (commitRuns && req.method === "GET") {
      const name = url.searchParams.get("check_name");
      const found = checkRuns.filter(
        (r) => r.head_sha === commitRuns[3] && (name === null || r.name === name),
      );
      return send(200, { total_count: found.length, check_runs: found });
    }
    const reviewList = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/reviews$/.exec(url.pathname);
    if (reviewList && req.method === "GET") {
      if (opts.refuseReviews)
        return send(
          opts.refuseReviews,
          { message: "Resource not accessible by integration" },
          { "x-accepted-github-permissions": "pull_requests=read" },
        );
      const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
      const slice = reviews.slice((page - 1) * pageSize, page * pageSize);
      const headers: Record<string, string> = {};
      if (page * pageSize < reviews.length) {
        headers.link = `<${origin}${url.pathname}?per_page=100&page=${page + 1}>; rel="next"`;
      }
      return send(200, slice, headers);
    }
    const pullList = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(url.pathname);
    const fileList = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/files$/.exec(url.pathname);
    if ((pullList || fileList) && req.method === "GET") {
      pullQueries.push(url.search);
      const headers: Record<string, string> =
        opts.rateLimitRemaining === undefined
          ? {}
          : { "x-ratelimit-remaining": String(opts.rateLimitRemaining) };
      const refused = fileList ? opts.refuseFiles?.[Number(fileList[3])] : opts.refusePulls;
      if (refused) return send(refused, { message: "Resource not accessible by integration" }, headers);
      if (!fileList) {
        const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
        const all = opts.pulls ?? [];
        const pulls = all.slice((page - 1) * pageSize, page * pageSize).map((p) => ({
          number: p.number,
          user: p.user ?? null,
          ...(p.head === undefined ? {} : { head: p.head }),
          ...(p.base === undefined ? {} : { base: p.base }),
          ...(p.draft === undefined ? {} : { draft: p.draft }),
          ...(p.updated_at === undefined ? {} : { updated_at: p.updated_at }),
        }));
        if (page * pageSize < all.length) {
          headers.link = `<${origin}${url.pathname}?page=${page + 1}>; rel="next"`;
        }
        return send(200, pulls, headers);
      }
      const found = opts.pulls?.find((p) => p.number === Number(fileList[3]));
      if (!found) return send(404, { message: "Not Found" }, headers);
      return send(200, found.files ?? [], headers);
    }
    if (list && req.method === "GET") {
      if (opts.refuseReads)
        return send(opts.refuseReads, { message: "Resource not accessible by integration" });
      const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
      const slice = comments.slice((page - 1) * pageSize, page * pageSize);
      const headers: Record<string, string> = {};
      if (page * pageSize < comments.length) {
        headers.link = `<${origin}${url.pathname}?per_page=100&page=${page + 1}>; rel="next"`;
      }
      return send(200, slice, headers);
    }
    if (list && req.method === "POST") {
      const parsed = JSON.parse(body) as { body: string };
      return send(201, add(parsed.body, "github-actions[bot]"));
    }
    if (one && req.method === "PATCH") {
      const found = comments.find((c) => c.id === Number(one[3]));
      if (!found) return send(404, { message: "Not Found" });
      found.body = (JSON.parse(body) as { body: string }).body;
      return send(200, found);
    }
    return send(404, { message: "Not Found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const c of opts.comments ?? []) add(c.body, c.login);
  return {
    url: origin,
    comments,
    reviews,
    checkRuns,
    calls,
    pullQueries,
    graphql,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
