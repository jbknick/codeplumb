// What the Action checks about its GitHub token (V3T-10), and the one place that removes the tokens from a child
// process's environment. The workflow token (`ghs_`) is the intended one; a personal token can usually write code, so
// the Action warns about it, and about a classic token whose scopes include a write scope. Nothing here makes a call.

export type TokenKind = "installation" | "personal" | "user" | "unknown";

/** `ghs_` is the workflow's installation token; `ghp_` and `github_pat_` are personal; `gho_` and `ghu_` are user tokens. */
export function tokenKind(token: string): TokenKind {
  if (token.startsWith("ghs_")) return "installation";
  if (token.startsWith("ghp_") || token.startsWith("github_pat_")) return "personal";
  if (token.startsWith("gho_") || token.startsWith("ghu_")) return "user";
  return "unknown";
}

const PREFIX = "::warning title=CodePlumb::";

/** The warning line for a token that is not the workflow token, or undefined. */
export function tokenWarning(token: string): string | undefined {
  const kind = tokenKind(token);
  if (kind !== "personal" && kind !== "user") return undefined;
  return `${PREFIX}github-token is not the workflow token. Keep the default github.token with the permissions in the Action's README; a personal token can usually write code.`;
}

/** The scopes of an `x-oauth-scopes` header reduced to `[a-z_:, ]`, at most 200 characters. */
function cleanScopes(header: string): string {
  return header
    .replace(/[^a-z_:, ]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/** The warning line for a classic token that carries a write scope, or undefined. */
export function scopeWarning(header: string | null): string | undefined {
  if (header === null) return undefined;
  const scopes = header
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const writes = scopes.some(
    (s) =>
      s === "repo" ||
      s === "public_repo" ||
      s === "workflow" ||
      s.startsWith("write:") ||
      s.startsWith("admin:"),
  );
  if (!writes) return undefined;
  return `${PREFIX}github-token can write: its scopes include ${cleanScopes(header)}.`;
}

/**
 * A watcher for one step: `start()` logs the personal-token warning (call it before the first GitHub call), and the
 * returned `onHeaders` is handed to the GitHub client, which calls it with each answer's headers; the first answer
 * with `x-oauth-scopes` may log the scope warning, once.
 */
export function tokenWatch(
  token: string,
  log: (line: string) => void,
): { start(): void; onHeaders(headers: Headers): void } {
  let scopesDone = false;
  return {
    start() {
      const line = tokenWarning(token);
      if (line !== undefined) log(line);
    },
    onHeaders(headers) {
      if (scopesDone) return;
      const header = headers.get("x-oauth-scopes");
      if (header === null) return;
      scopesDone = true;
      const line = scopeWarning(header);
      if (line !== undefined) log(line);
    },
  };
}

/**
 * The text that tells a user which permission a refused call lacked, from the `x-accepted-github-permissions` header
 * (`checks=write`, or `pull_requests=write; issues=write`, of which the first entry is used), or undefined. It never
 * suggests `contents: write`.
 */
export function permissionHint(header: string): string | undefined {
  const first = header.split(";")[0]?.trim() ?? "";
  const m = /^([a-z_]{1,40})=(read|write)$/.exec(first);
  if (!m) return undefined;
  const [, name, level] = m;
  if (name === "contents" && level === "write") return undefined;
  return `the token lacks ${first}: add "${name?.replaceAll("_", "-")}: ${level}" to the job's permissions`;
}

/** The environment for a child process: the GitHub token and the Actions runtime token removed. */
export function withoutGithubTokens(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of ["CODEPLUMB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "ACTIONS_RUNTIME_TOKEN"]) delete out[k];
  return out;
}
