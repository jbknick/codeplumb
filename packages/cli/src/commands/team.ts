import {
  CodePlumbError,
  type CodePlumbPaths,
  isTeamServerUrl,
  loadConfig,
  NOT_LINKED_LINE,
  normalizeServer,
  openTeamCache,
  pullTeamCache,
  readCacheSummary,
  readCredential,
  removeCredential,
  resolveTeamSettings,
  type SendCountsResult,
  saveProjectConfig,
  sendDriftCounts,
  syncTeamDescriptions,
  type TeamCacheSummary,
  type TeamClient,
  teamClient,
  teamCountsOn,
  writeCredential,
} from "@codeplumb/core";
import type { Command } from "commander";
import { EXIT_ERROR, EXIT_OK, fail, resolveCliPaths, writeStdout } from "./shared.js";
import { teamBasePass } from "./team-base-pass.js";
import { teamBoundaries } from "./team-boundaries.js";
import { teamCollisions } from "./team-collisions.js";
import { teamCrossRepo } from "./team-cross-repo.js";
import { teamLandingOrder } from "./team-landing-order.js";
import { type PublishKind, teamPublish } from "./team-publish.js";

/** Everything a team command needs from outside, so a test can run it against the fake server with no process. */
export interface TeamContext {
  paths: CodePlumbPaths;
  env: NodeJS.ProcessEnv;
  out(text: string): void;
  err(text: string): void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const NO_SERVER = "No server. Pass --server or run codeplumb team link first.";
const sleepFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `BCDFGHJK` is shown as `BCDF-GHJK`. */
function showCode(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

/** The one line a failed command prints (the token is never part of it). */
function errorLine(err: CodePlumbError, org: string | undefined, server: string | undefined): string {
  if (err.code === "team_unauthorized") {
    return "team_unauthorized: The server did not accept the token. Run codeplumb team login.";
  }
  if (err.code === "team_forbidden" && org !== undefined && server !== undefined) {
    return `team_forbidden: You are not a member of ${org} on ${server}.`;
  }
  return `${err.code}: ${err.message}`;
}

function checkedServer(raw: string): string {
  const server = normalizeServer(raw);
  if (!isTeamServerUrl(server)) {
    throw new CodePlumbError(
      "team_config",
      "The server must be an https URL (http only for localhost and 127.0.0.1).",
    );
  }
  return server;
}

/** Runs a command body, turning a `CodePlumbError` into one stderr line and exit code 1. */
async function guarded(
  ctx: TeamContext,
  where: () => { org?: string; server?: string },
  body: () => Promise<number>,
): Promise<number> {
  try {
    return await body();
  } catch (err) {
    if (err instanceof CodePlumbError) {
      const { org, server } = where();
      ctx.err(`${errorLine(err, org, server)}\n`);
      return EXIT_ERROR;
    }
    throw err;
  }
}

function clientOptions(ctx: TeamContext) {
  return { env: ctx.env, ...(ctx.fetch === undefined ? {} : { fetch: ctx.fetch }) };
}

export async function teamLogin(ctx: TeamContext, opts: { server?: string }): Promise<number> {
  const config = loadConfig(ctx.paths);
  let server: string | undefined;
  return guarded(
    ctx,
    () => ({ server }),
    async () => {
      server =
        opts.server === undefined ? resolveTeamSettings(config, ctx.env).server : checkedServer(opts.server);
      if (server === undefined) {
        ctx.err(`${NO_SERVER}\n`);
        return EXIT_ERROR;
      }
      const sleep = ctx.sleep ?? sleepFor;
      const now = ctx.now ?? Date.now;
      const anonymous = teamClient(ctx.paths, config, {
        ...clientOptions(ctx),
        server,
        org: null,
        token: null,
      });
      const code = await anonymous.deviceCode();
      // RFC 8628: verification_uri_complete already holds the code, so the page opens pre-filled.
      // The code is printed on its own line either way, so it can be compared with the one on the page.
      const opening =
        code.verification_uri_complete === undefined
          ? `Open ${code.verification_uri} and enter the code:`
          : `Open ${code.verification_uri_complete} and check that the page shows this code:`;
      ctx.out(
        [
          opening,
          "",
          `    ${showCode(code.user_code)}`,
          "",
          `Waiting for approval... (expires in ${Math.max(1, Math.round(code.expires_in / 60))} minutes)`,
          "",
        ].join("\n"),
      );

      // CODEPLUMB_DEVICE_POLL_MS replaces the server's polling interval; tests set it so a sign-in does not wait 5 s.
      const override = Number(ctx.env.CODEPLUMB_DEVICE_POLL_MS);
      let interval = Number.isInteger(override) && override > 0 ? override : code.interval * 1000;
      const deadline = now() + code.expires_in * 1000;
      for (;;) {
        await sleep(interval);
        if (now() > deadline) throw new CodePlumbError("team_rejected", "The code expired.");
        const answer = await anonymous.deviceToken(code.device_code);
        if (answer.status === "pending") continue;
        if (answer.status === "slow_down") {
          interval += 5000;
          continue;
        }
        if (answer.status === "denied") throw new CodePlumbError("team_rejected", "The sign-in was denied.");
        if (answer.status === "expired") throw new CodePlumbError("team_rejected", "The code expired.");

        // Read the GitHub login with the new token and no organization: no link exists yet.
        const signedIn = teamClient(ctx.paths, config, {
          ...clientOptions(ctx),
          server,
          org: null,
          token: answer.accessToken,
        });
        const who = await signedIn.whoami();
        writeCredential(
          server,
          {
            token: answer.accessToken,
            user: who.user ?? "unknown",
            expires_at: new Date(now() + answer.expiresIn * 1000).toISOString(),
          },
          ctx.env,
        );
        ctx.out(`Signed in as ${who.user ?? "unknown"} on ${server}.\n`);
        return EXIT_OK;
      }
    },
  );
}

export async function teamLink(ctx: TeamContext, opts: { server: string; org: string }): Promise<number> {
  const repo = ctx.paths.repo;
  let server: string | undefined;
  return guarded(
    ctx,
    () => ({ server, org: opts.org }),
    async () => {
      server = checkedServer(opts.server);
      if (opts.org.trim() === "")
        throw new CodePlumbError("team_config", "The organization must not be empty.");
      saveProjectConfig(ctx.paths, { team: { server, org: opts.org } });

      const linked = `Linked ${repo} to ${opts.org} on ${server}.`;
      const client = teamClient(ctx.paths, loadConfig(ctx.paths), {
        ...clientOptions(ctx),
        server,
        org: opts.org,
      });
      if (!client.hasToken) {
        ctx.out(`${linked} Run codeplumb team login.\n`);
        return EXIT_OK;
      }
      // The link is saved before the server is asked, so a failed check warns and never blocks (exit 0).
      try {
        const who = await client.whoami({ repo });
        ctx.out(
          who.repo_connected ? `${linked}\n` : `Linked, but ${repo} is not connected on the server yet.\n`,
        );
      } catch (err) {
        if (!(err instanceof CodePlumbError)) throw err;
        ctx.out(`${linked}\n`);
        const warning =
          err.code === "team_unreachable"
            ? `Could not check the link: ${err.message}`
            : errorLine(err, opts.org, server);
        ctx.err(`${warning}\n`);
      }
      return EXIT_OK;
    },
  );
}

/** `126` seconds is `2 min`: whole seconds under a minute, then minutes, hours and days. */
export function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h`;
  return `${Math.floor(seconds / 86_400)} d`;
}

/** The `cache:` line of `codeplumb team status`; `cache: empty` before the first pull. */
function cacheLine(cache: TeamCacheSummary): string {
  if (cache.age_s === null) return "cache:     empty";
  return `cache:     ${cache.change_sets} open changes, pulled ${formatAge(cache.age_s)} ago`;
}

export async function teamStatus(
  ctx: TeamContext,
  opts: { json?: boolean; pull?: boolean },
): Promise<number> {
  const config = loadConfig(ctx.paths);
  const settings = resolveTeamSettings(config, ctx.env);
  const { server } = settings;
  const isCi = settings.token?.startsWith("gct_") === true;
  if (server === undefined || (settings.org === undefined && !isCi)) {
    ctx.err(`${NOT_LINKED_LINE}\n`);
    return EXIT_ERROR;
  }
  return guarded(
    ctx,
    () => ({ server, ...(settings.org === undefined ? {} : { org: settings.org }) }),
    async () => {
      const client: TeamClient = teamClient(ctx.paths, config, clientOptions(ctx));
      const stored = settings.token === undefined ? readCredential(server, ctx.env) : undefined;
      const repo = ctx.paths.repo;
      let org = settings.org ?? "";
      let user: string | null = stored?.user ?? null;
      let reachable = true;
      let protocol: number | null = null;
      let signedIn = client.hasToken;
      try {
        const who = await client.whoami({ repo });
        protocol = who.protocol;
        org = settings.org ?? who.org ?? org;
        user = who.user ?? (who.kind === "ci" ? "ci token" : user);
      } catch (err) {
        if (!(err instanceof CodePlumbError)) throw err;
        if (err.code === "team_unreachable") reachable = false;
        else if (err.code === "team_unauthorized" && !client.hasToken) {
          signedIn = false; // the server answered, so it is reachable; there is just no sign-in
          protocol = client.serverProtocol();
        } else throw err;
      }
      const shownUser = signedIn ? user : null;
      // `--pull` is the one place a command asks the server for team state; a failed pull only sets `last_error`.
      if (opts.pull === true) {
        await pullTeamCache(ctx.paths, config, {
          env: ctx.env,
          ...(ctx.fetch === undefined ? {} : { fetch: ctx.fetch }),
          ...(ctx.now === undefined ? {} : { now: ctx.now }),
        });
      }
      const readonly = openTeamCache(ctx.paths, { readonly: true });
      const cache = readCacheSummary(readonly, (ctx.now ?? Date.now)());
      readonly?.close();
      if (opts.json === true) {
        ctx.out(`${JSON.stringify({ server, org, user: shownUser, repo, reachable, protocol, cache })}\n`);
      } else {
        const userText = shownUser ?? (signedIn ? "unknown" : "not signed in");
        ctx.out(
          [
            `server:    ${server}`,
            `org:       ${org}`,
            `user:      ${userText}`,
            `repo:      ${repo}`,
            `reachable: ${reachable ? "yes" : "no"}`,
            cacheLine(cache),
            "",
          ].join("\n"),
        );
      }
      return reachable && signedIn ? EXIT_OK : EXIT_ERROR;
    },
  );
}

/** Why a send did not (fully) go, as the text after `counts not sent: `; null when both months were sent. */
function notSentReasons(result: SendCountsResult): string[] {
  if ("skipped" in result) {
    switch (result.skipped) {
      case "off":
        return [];
      case "no_team":
        return ["no team is linked"];
      case "no_user_token":
        return ["needs a signed-in user: codeplumb team login"];
      case "protocol":
        return [`server protocol ${result.serverProtocol}`];
    }
  }
  return result.notSent.map((n) => `${n.month}: ${n.message}`);
}

/**
 * `codeplumb team pull`: pulls the team cache as `team status --pull` does, then, only when `team.counts` is on, sends
 * the counts (`sendDriftCounts`). A counts problem prints one stderr line and never changes the pull's exit code.
 */
export async function teamPull(ctx: TeamContext, opts: { json?: boolean }): Promise<number> {
  const config = loadConfig(ctx.paths);
  const pulled = await pullTeamCache(ctx.paths, config, {
    env: ctx.env,
    ...(ctx.fetch === undefined ? {} : { fetch: ctx.fetch }),
    ...(ctx.now === undefined ? {} : { now: ctx.now }),
  });
  let code = EXIT_OK;
  if (opts.json !== true) ctx.out(`pulled: ${pulled.change_sets} open changes\n`);
  if (pulled.status === "failed") {
    ctx.err(`codeplumb: ${pulled.error ?? "the pull failed"}\n`);
    code = EXIT_ERROR;
  }
  let counts: SendCountsResult | undefined;
  const lines: string[] = [];
  const errors: string[] = [];
  if (teamCountsOn(config)) {
    try {
      counts = await sendDriftCounts(ctx.paths, config, {
        env: ctx.env,
        ...(ctx.fetch === undefined ? {} : { fetch: ctx.fetch }),
        ...(ctx.now === undefined ? {} : { now: ctx.now }),
      });
      if ("sent" in counts && "notSent" in counts && counts.sent.length > 0) {
        lines.push(`counts: sent ${counts.sent.map((s) => s.month).join(" and ")}`);
      }
      errors.push(...notSentReasons(counts));
    } catch (err) {
      if (!(err instanceof CodePlumbError)) throw err;
      errors.push(err.message);
    }
  }
  if (opts.json === true) {
    ctx.out(`${JSON.stringify({ pulled: pulled.change_sets, counts: counts ?? null, errors })}\n`);
  } else {
    for (const line of lines) ctx.out(`${line}\n`);
    for (const reason of errors) ctx.err(`counts not sent: ${reason}\n`);
  }
  return code;
}

export async function teamLogout(ctx: TeamContext, opts: { server?: string }): Promise<number> {
  return guarded(
    ctx,
    () => ({}),
    async () => {
      const server =
        opts.server === undefined
          ? resolveTeamSettings(loadConfig(ctx.paths), ctx.env).server
          : checkedServer(opts.server);
      if (server === undefined) {
        ctx.err(`${NO_SERVER}\n`);
        return EXIT_ERROR;
      }
      ctx.out(
        removeCredential(server, ctx.env) ? `Signed out of ${server}.\n` : `Not signed in on ${server}.\n`,
      );
      return EXIT_OK;
    },
  );
}

const SYNC_NOT_LINKED = "not linked to a team";
const SYNC_CI_LINE = "Descriptions need a signed-in user. Run codeplumb team login.";

/**
 * `codeplumb team sync-descriptions`: downloads the team's descriptions for the functions this machine has none for.
 * It never uploads and never overwrites a local description; `team.upload.descriptions` does not apply to it.
 */
export async function teamSyncDescriptions(ctx: TeamContext, opts: { json?: boolean }): Promise<number> {
  const config = loadConfig(ctx.paths);
  const settings = resolveTeamSettings(config, ctx.env);
  return guarded(
    ctx,
    () => ({
      ...(settings.org === undefined ? {} : { org: settings.org }),
      ...(settings.server === undefined ? {} : { server: settings.server }),
    }),
    async () => {
      try {
        const outcome = await syncTeamDescriptions(ctx.paths, config, {
          env: ctx.env,
          ...(ctx.fetch === undefined ? {} : { fetch: ctx.fetch }),
          log: (line) => ctx.err(`${line}\n`),
        });
        if (outcome.status === "not_linked") {
          ctx.err(`${SYNC_NOT_LINKED}\n`);
          return EXIT_ERROR;
        }
        if (outcome.status === "ci_token") {
          ctx.err(`${SYNC_CI_LINE}\n`);
          return EXIT_ERROR;
        }
        ctx.out(
          opts.json === true
            ? `${JSON.stringify({ asked: outcome.asked, filled: outcome.filled })}\n`
            : `filled ${outcome.filled} of ${outcome.asked} functions without a description\n`,
        );
        return EXIT_OK;
      } catch (err) {
        if (err instanceof CodePlumbError && err.code === "team_forbidden") {
          ctx.err(`${SYNC_CI_LINE}\n`);
          return EXIT_ERROR;
        }
        throw err;
      }
    },
  );
}

function run(body: (ctx: TeamContext) => Promise<number>): () => Promise<void> {
  return async () => {
    try {
      process.exitCode = await body({
        paths: resolveCliPaths({}),
        env: process.env,
        out: writeStdout,
        err: (text) => process.stderr.write(text),
      });
    } catch (err) {
      process.exitCode = fail(err);
    }
  };
}

export function registerTeam(program: Command): void {
  const team = program
    .command("team")
    .description("Connect this checkout to a team server (sign in, link, check the connection)");

  team
    .command("login")
    .description("Sign in to a team server with a code")
    .option("--server <url>", "the team server (default: CODEPLUMB_SERVER, then team.server)")
    .action((opts: { server?: string }) => run((ctx) => teamLogin(ctx, opts))());

  team
    .command("link")
    .description("Say which server and organization this repo belongs to")
    .requiredOption("--server <url>", "the team server")
    .requiredOption("--org <slug>", "the organization slug")
    .action((opts: { server: string; org: string }) => run((ctx) => teamLink(ctx, opts))());

  team
    .command("status")
    .description(
      "Show the server, organization, user and repo, whether the server answers, and the team cache",
    )
    .option("--json", "print one JSON line")
    .option("--pull", "pull team state from the server first")
    .action((opts: { json?: boolean; pull?: boolean }) => run((ctx) => teamStatus(ctx, opts))());

  team
    .command("pull")
    .description(
      "Pull team state from the server into the local cache; with team.counts on, also send this machine's counts",
    )
    .option("--json", "print one JSON line")
    .action((opts: { json?: boolean }) => run((ctx) => teamPull(ctx, opts))());

  team
    .command("logout")
    .description("Remove the stored sign-in for a server")
    .option("--server <url>", "the team server (default: CODEPLUMB_SERVER, then team.server)")
    .action((opts: { server?: string }) => run((ctx) => teamLogout(ctx, opts))());

  team
    .command("boundaries")
    .description(
      "List the edges of the changed functions and files that break a team group's mayUse (read from the team server)",
    )
    .requiredOption("--base <sha>", "the base of the range")
    .requiredOption("--head <sha>", "the head of the range")
    .option("--json", "print { crossings, total } as JSON")
    .action((opts: { base: string; head: string; json?: boolean }) =>
      run((ctx) =>
        teamBoundaries(ctx, {
          base: opts.base,
          head: opts.head,
          ...(opts.json === true ? { json: true } : {}),
        }),
      )(),
    );

  team
    .command("collisions")
    .description(
      "List the open change sets that collide with a pull request (its own change set, built here, against the team's pull)",
    )
    .requiredOption("--base <sha>", "the base of the pull request")
    .requiredOption("--head <sha>", "the head of the pull request")
    .requiredOption("--pr <n>", "the pull request number")
    .requiredOption("--owner <login>", "the pull request's author")
    .requiredOption("--head-ref <name>", "the pull request's head branch")
    .requiredOption("--base-branch <name>", "the branch it targets")
    .option("--created-at <iso>", "when the pull request was opened (env CODEPLUMB_PR_CREATED_AT)")
    .option("--json", "print { collisions, owners } as JSON")
    .action(
      (opts: {
        base: string;
        head: string;
        pr: string;
        owner: string;
        headRef: string;
        baseBranch: string;
        createdAt?: string;
        json?: boolean;
      }) =>
        run((ctx) => {
          if (!/^[1-9]\d{0,8}$/.test(opts.pr)) {
            ctx.err("--pr must be a pull request number\n");
            return Promise.resolve(2);
          }
          return teamCollisions(ctx, {
            base: opts.base,
            head: opts.head,
            pr: Number(opts.pr),
            owner: opts.owner,
            headRef: opts.headRef,
            baseBranch: opts.baseBranch,
            ...(opts.createdAt === undefined ? {} : { createdAt: opts.createdAt }),
            ...(opts.json === true ? { json: true } : {}),
          });
        })(),
    );

  team
    .command("cross-repo")
    .description(
      "List the other repositories of the team that call or serve what a pull request's change set serves or calls",
    )
    .requiredOption("--base <sha>", "the base of the pull request")
    .requiredOption("--head <sha>", "the head of the pull request")
    .requiredOption("--pr <n>", "the pull request number")
    .requiredOption("--owner <login>", "the pull request's author")
    .requiredOption("--head-ref <name>", "the pull request's head branch")
    .requiredOption("--base-branch <name>", "the branch it targets")
    .option("--created-at <iso>", "when the pull request was opened (env CODEPLUMB_PR_CREATED_AT)")
    .option("--private", "the asking repository is private: name the other repositories and pull requests")
    .option("--json", "print { findings } as JSON")
    .option(
      "--limit-ms <n>",
      "the time limit of this command, in milliseconds (the base pass stays inside it)",
    )
    .action(
      (opts: {
        limitMs?: string;
        base: string;
        head: string;
        pr: string;
        owner: string;
        headRef: string;
        baseBranch: string;
        createdAt?: string;
        private?: boolean;
        json?: boolean;
      }) =>
        run((ctx) => {
          if (!/^[1-9]\d{0,8}$/.test(opts.pr)) {
            ctx.err("--pr must be a pull request number\n");
            return Promise.resolve(2);
          }
          return teamCrossRepo(ctx, {
            ...(opts.limitMs !== undefined && /^[1-9]\d{0,8}$/.test(opts.limitMs)
              ? { limitMs: Number(opts.limitMs) }
              : {}),
            base: opts.base,
            head: opts.head,
            pr: Number(opts.pr),
            owner: opts.owner,
            headRef: opts.headRef,
            baseBranch: opts.baseBranch,
            ...(opts.createdAt === undefined ? {} : { createdAt: opts.createdAt }),
            ...(opts.private === true ? { names: true } : {}),
            ...(opts.json === true ? { json: true } : {}),
          });
        })(),
    );

  // Internal: the child process of the removed-route pass of `codeplumb changes`. Not listed in help.
  team.command("base-pass", { hidden: true }).action(() => run((ctx) => teamBasePass(ctx))());

  team
    .command("landing-order")
    .description("List which open pull requests should wait for another one to land first")
    .option("--json", "print { available, pulls } as JSON")
    .action((opts: { json?: boolean }) => run((ctx) => teamLandingOrder(ctx, opts))());

  team
    .command("sync-descriptions")
    .description("Fill in the descriptions the team already has for functions this machine has none for")
    .option("--json", 'print one JSON line: { "asked": <m>, "filled": <n> }')
    .action((opts: { json?: boolean }) => run((ctx) => teamSyncDescriptions(ctx, opts))());

  for (const action of ["publish", "unpublish"] as const) {
    const group = team
      .command(action)
      .description(
        action === "publish"
          ? "Send a local view or group to the team"
          : "Remove a view or group the team has published",
      );
    for (const kind of ["view", "group"] as const satisfies readonly PublishKind[]) {
      group
        .command(`${kind} <id>`)
        .description(
          action === "publish"
            ? `Send the local ${kind} <id> to the team`
            : `Remove the ${kind} <id> from the team (it must also exist locally)`,
        )
        .option("--json", "print one JSON line")
        .action((id: string, opts: { json?: boolean }) =>
          run((ctx) =>
            teamPublish(ctx, { action, kind, id, ...(opts.json === true ? { json: true } : {}) }),
          )(),
        );
    }
  }
}
