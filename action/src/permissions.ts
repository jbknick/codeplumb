// The permissions the Action needs (V3T-10), per `mode`, and every GitHub REST call it can make. None of them is
// `contents: write`: the Action reads the checkout and the base commit's files with git, and writes only a pull request
// comment and a check run. The table here is what `action/README.md` and `action/SECURITY-BRIEF.md` print, and the tests
// check both against it. A new GitHub call adds its row to `ENDPOINTS` in the same change.

export type Mode = "comment" | "check" | "both";
/** In this order; `comment` is the default. */
export const MODES: readonly Mode[] = ["comment", "check", "both"];

export type Scope = "contents" | "checks" | "pull-requests";
export type Level = "read" | "write";

/** The scopes in the order the table, the README and the YAML blocks list them. */
export const SCOPES: readonly Scope[] = ["contents", "checks", "pull-requests"];

export const PERMISSIONS: Record<Mode, Readonly<Partial<Record<Scope, Level>>>> = {
  comment: { contents: "read", "pull-requests": "write" },
  check: { contents: "read", checks: "write", "pull-requests": "read" },
  both: { contents: "read", checks: "write", "pull-requests": "write" },
};

export interface Endpoint {
  method: "GET" | "POST" | "PATCH";
  /** A pattern over `/repos/{owner}/{repo}/...`; each `{name}` is one path segment. */
  path: string;
  scope: Scope;
  level: Level;
  /** The modes in which the Action makes this call. */
  modes: readonly Mode[];
}

/** One row per GitHub REST call the Action can make. */
export const ENDPOINTS: readonly Endpoint[] = [
  // GithubComments (github.ts) and post-failure.sh
  {
    method: "GET",
    path: "/repos/{owner}/{repo}/issues/{n}/comments",
    scope: "pull-requests",
    level: "read",
    modes: ["comment", "both"],
  },
  {
    method: "POST",
    path: "/repos/{owner}/{repo}/issues/{n}/comments",
    scope: "pull-requests",
    level: "write",
    modes: ["comment", "both"],
  },
  {
    method: "PATCH",
    path: "/repos/{owner}/{repo}/issues/comments/{id}",
    scope: "pull-requests",
    level: "write",
    modes: ["comment", "both"],
  },
  // GithubChecks (checks.ts) and post-failure.sh
  {
    method: "POST",
    path: "/repos/{owner}/{repo}/check-runs",
    scope: "checks",
    level: "write",
    modes: ["check", "both"],
  },
  {
    method: "PATCH",
    path: "/repos/{owner}/{repo}/check-runs/{id}",
    scope: "checks",
    level: "write",
    modes: ["check", "both"],
  },
  // The approval check's review list (approval.ts, V3T-11), `?per_page=100`, followed by `Link` pages
  {
    method: "GET",
    path: "/repos/{owner}/{repo}/pulls/{n}/reviews",
    scope: "pull-requests",
    level: "read",
    modes: MODES,
  },
  // The upload step's branch lookup (upload.ts), `?head=<owner>:<branch>&state=open`, and the comment's list of open
  // pull requests on the same base (overlap.ts), both with github.token
  { method: "GET", path: "/repos/{owner}/{repo}/pulls", scope: "pull-requests", level: "read", modes: MODES },
  // overlap.ts, on a shallow checkout or when its fetch fails, `?per_page=100`
  {
    method: "GET",
    path: "/repos/{owner}/{repo}/pulls/{n}/files",
    scope: "pull-requests",
    level: "read",
    modes: ["comment", "both"],
  },
];

const pattern = (path: string): RegExp =>
  new RegExp(`^${path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[a-z]+\}/g, "[^/]+")}$`);

/** The row of `ENDPOINTS` that a request (path without its query) matches in `mode`, or undefined. */
export function endpointFor(mode: Mode, method: string, path: string): Endpoint | undefined {
  return ENDPOINTS.find((e) => e.method === method && e.modes.includes(mode) && pattern(e.path).test(path));
}

/** Whether `have` grants at least `need` (write includes read). */
export const grants = (have: Level | undefined, need: Level): boolean =>
  have === "write" || (have === "read" && need === "read");

/** The YAML a workflow puts under the job: `permissions:` and one `  <scope>: <level>` line per granted scope. */
export function permissionsBlock(mode: Mode): string {
  const lines = ["permissions:"];
  for (const scope of SCOPES) {
    const level = PERMISSIONS[mode][scope];
    if (level !== undefined) lines.push(`  ${scope}: ${level}`);
  }
  return `${lines.join("\n")}\n`;
}
