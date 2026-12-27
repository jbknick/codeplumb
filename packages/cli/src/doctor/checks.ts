import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanUntrustedText } from "@codeplumb/core";
import {
  ANTIGRAVITY_INSTALL,
  ANTIGRAVITY_STOP_COMMAND,
  antigravityMentioned,
  antigravityRoots,
} from "../setup/antigravity.js";
import { CLAUDE_INSTALL, claudePluginInstalled, claudeStopCommand } from "../setup/claude.js";
import { codexDir } from "../setup/codex.js";
import { COPILOT_HOOK_SECONDS, COPILOT_SPEC, copilotHooksFile, copilotMcpFile } from "../setup/copilot.js";
import { findOnPath, SIGNS } from "../setup/detect.js";
import {
  type Ctx,
  hasOurRaw,
  hookCommand,
  isOurServer,
  PROJECT_HOOK_MARKER,
  readIfExists,
} from "../setup/files.js";
import { type Entry, EVENTS, hookEntries, ours, readJson } from "../setup/hooksDoc.js";
import type { HarnessId } from "../setup/index.js";
import {
  OPENCODE_EVENTS,
  OPENCODE_MARKER,
  OPENCODE_SPEC,
  opencodeConfigFile,
  opencodePluginFile,
  opencodeProgram,
} from "../setup/opencode.js";
import { antigravityConfigFile, fingerprint, readSetupState } from "../setup/state.js";
import { type CheckResult, fail, pass, skip, warn } from "./report.js";

export interface DoctorOptions {
  ctx: Ctx;
  /** A hook command must finish within this many ms. */
  hookTimeoutMs?: number;
  /** Copilot CLI hooks slower than this many ms get a WARN (default 5000; its 30 s timeout fails open). */
  slowHookMs?: number;
}

export const HOOK_TIMEOUT_MS = 1000;
export { hookEntries };

/** True when the file exists, holds text, and that text is not valid JSON (a blank file is not broken). */
function notJson(file: string): boolean {
  let text: string | undefined;
  try {
    text = readIfExists(file);
  } catch {
    return false;
  }
  if (text === undefined || text.trim() === "") return false;
  try {
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

/** Only `.json` files are parsed: a hooks directory may sit next to TOML config that is not JSON. */
const isBrokenJson = (file: string): boolean => file.endsWith(".json") && notJson(file);

/** The program a hook command runs: its first quoted word, else its first word. */
export function commandProgram(command: string): string {
  // A project hook looks `codeplumb` up on PATH.
  if (command.includes(PROJECT_HOOK_MARKER)) return "codeplumb";
  const m = /^\s*"([^"]+)"/.exec(command) ?? /^\s*(\S+)/.exec(command);
  return m?.[1] ?? "";
}

interface Located {
  /** Hook entries found (empty when none). */
  entries: Entry[];
  /** Directory commands run from and relative programs resolve against. */
  root: string;
  files: string[];
  /** The plugin folder comes from the project, so its hook is not test-run. */
  fromProject?: boolean;
  /** Why nothing was found. */
  missing?: string;
  /** Hook files that exist but are not valid JSON; reported before anything else about the harness. */
  broken?: string[];
  fix: string;
}

function claudeHooks(ctx: Ctx): Located {
  const fix = CLAUDE_INSTALL;
  const installed = readJson(path.join(ctx.home, ".claude", "plugins", "installed_plugins.json")) as
    | { plugins?: Record<string, { installPath?: unknown }[]> }
    | undefined;
  for (const [key, list] of Object.entries(installed?.plugins ?? {})) {
    if (!key.startsWith("codeplumb@")) continue;
    const root = list?.map((p) => p.installPath).find((p): p is string => typeof p === "string");
    if (!root) continue;
    const file = path.join(root, "hooks", "hooks.json");
    const entries = hookEntries(readJson(file))
      .filter(ours)
      .map((e) => ({ ...e, command: e.command.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, root) }));
    return {
      entries,
      root,
      files: [file],
      fix,
      ...(notJson(file) ? { broken: [file] } : {}),
      missing: entries.length ? undefined : `no CodePlumb hooks in ${file}`,
    };
  }
  return {
    entries: [],
    root: ctx.cwd,
    files: [],
    fix,
    missing: claudePluginInstalled(ctx)
      ? "plugin install path not found"
      : "the CodePlumb plugin is not installed",
  };
}

/** True when the folder, with symlinks resolved, is inside the current project (or cannot be resolved). */
function insideProject(dir: string, ctx: Ctx): boolean {
  const within = (parent: string, child: string): boolean => {
    const rel = path.relative(parent, child);
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  try {
    const real = fs.realpathSync.native(dir);
    const home = fs.realpathSync.native(ctx.home);
    return projectDirs(ctx.cwd).some((d) => {
      const project = fs.realpathSync.native(d);
      // A directory that holds HOME (doctor run from there) is not a project; it holds every global install.
      return !within(project, home) && within(project, real);
    });
  } catch {
    return true;
  }
}

function antigravityHooks(ctx: Ctx): Located {
  const fix = ANTIGRAVITY_INSTALL;
  const roots = antigravityRoots(ctx);
  const broken: string[] = [];
  for (const { root, origin } of roots) {
    const file = path.join(root, "hooks.json");
    if (notJson(file)) broken.push(file);
    const entries = hookEntries(readJson(file)).filter(ours);
    if (entries.length) {
      const fromProject = origin === "project" || insideProject(root, ctx);
      return { entries, root, files: [file], fix, fromProject };
    }
  }
  return {
    entries: [],
    root: ctx.cwd,
    files: [],
    fix,
    ...(broken.length > 0 ? { broken } : {}),
    missing: antigravityMentioned(ctx)
      ? "plugin registered but its hooks.json was not found"
      : "the CodePlumb plugin is not registered",
  };
}

function shimHooks(ctx: Ctx, files: string[], id: HarnessId): Located {
  const entries = files.flatMap((f) => hookEntries(readJson(f)).filter((e) => hasOurRaw(e.command)));
  return {
    entries,
    root: ctx.cwd,
    files,
    fix: `codeplumb setup --harness ${id}`,
    ...(files.some(isBrokenJson) ? { broken: files.filter(isBrokenJson) } : {}),
    missing: entries.length ? undefined : `no CodePlumb hooks in ${files.join(" or ")}`,
  };
}

const grokFiles = (ctx: Ctx): string[] => {
  const base = ctx.project ? ctx.cwd : ctx.home;
  return [path.join(base, ".grok", "hooks", "codeplumb.json"), path.join(base, ".cursor", "hooks.json")];
};

const copilotFiles = (ctx: Ctx): string[] => [copilotHooksFile(ctx, false), copilotHooksFile(ctx, true)];

/** The OpenCode plugin's hooks: one entry per OpenCode event the generated plugin source handles. */
function opencodeHooks(ctx: Ctx): Located {
  const fix = "codeplumb setup --harness opencode";
  const files = [opencodePluginFile(ctx, false), opencodePluginFile(ctx, true)];
  for (const file of files) {
    const text = readIfExists(file);
    if (text === undefined || !text.startsWith(OPENCODE_MARKER)) continue;
    const shim = /^const SHIM = ("(?:[^"\\]|\\.)*");$/m.exec(text)?.[1];
    let program = "";
    try {
      program = shim ? (JSON.parse(shim) as string) : "";
    } catch {
      // unreadable path: the shim check reports it
    }
    const entries = (Object.entries(OPENCODE_EVENTS) as [keyof typeof OPENCODE_EVENTS, string][])
      .filter(([, ev]) => text.includes(`event.type === "${ev}"`))
      .map(([hook]) => ({
        event: hook === "session-start" ? "sessionstart" : hook === "post-tool-use" ? "posttooluse" : "stop",
        command: `"${program}" hook ${hook} --host opencode`,
      }));
    return { entries, root: ctx.cwd, files: [file], fix };
  }
  return { entries: [], root: ctx.cwd, files, fix, missing: `no CodePlumb plugin in ${files.join(" or ")}` };
}

function locate(ctx: Ctx, id: HarnessId): Located {
  if (id === "opencode") return opencodeHooks(ctx);
  if (id === "copilot") return shimHooks(ctx, copilotFiles(ctx), id);
  if (id === "claude") return claudeHooks(ctx);
  if (id === "antigravity") return antigravityHooks(ctx);
  if (id === "codex") return shimHooks(ctx, [path.join(codexDir(ctx, ctx.project), "hooks.json")], id);
  return shimHooks(ctx, grokFiles(ctx), id);
}

const HOST_OF: Record<HarnessId, string> = {
  claude: "claude",
  codex: "codex",
  antigravity: "antigravity",
  grok: "grok",
  opencode: "opencode",
  copilot: "copilot",
};

/** A Stop input each host's parser accepts; `continuationActive` is true so no re-prompt can start. */
export function cannedStopInput(host: string, cwd: string): string {
  if (host === "antigravity")
    return JSON.stringify({ conversationId: "doctor", cwd, continuationActive: true });
  if (host === "grok")
    return JSON.stringify({ sessionId: "doctor", hookEventName: "Stop", cwd, loopCount: 1 });
  if (host === "opencode")
    return JSON.stringify({ host: "opencode", sessionId: "doctor", cwd, continuationActive: true });
  if (host === "copilot") return JSON.stringify({ sessionId: "doctor", cwd, stop_hook_active: true });
  return JSON.stringify({ session_id: "doctor", cwd, hook_event_name: "Stop", stop_hook_active: true });
}

/** One form of the Stop command CodePlumb installs: the text in the hooks file and the program call it stands for. */
interface InstalledCommand {
  command: string;
  argv: [string, ...string[]];
}

/** Every Stop command CodePlumb installs for `host`; `root` is the plugin folder (Claude Code, Antigravity). */
function installedStopCommands(ctx: Ctx, host: HarnessId, root: string): InstalledCommand[] {
  if (host === "claude")
    return [{ command: claudeStopCommand(root), argv: [`${root}/bin/codeplumb`, "hook", "stop"] }];
  const args = ["hook", "stop", "--host", host];
  if (host === "antigravity")
    return [{ command: ANTIGRAVITY_STOP_COMMAND, argv: ["./bin/codeplumb", ...args] }];
  // User and project scope both count: a hooks file of either may be the one found.
  return [false, true].map((project) => {
    if (host !== "opencode") {
      const command = hookCommand({ shim: ctx.shim, project }, "stop", host);
      return { command, argv: [project ? "codeplumb" : ctx.shim, ...args] };
    }
    // OpenCode has no command text of its own: this is the one `opencodeHooks` builds from the plugin's program.
    const program = opencodeProgram(ctx.shim, project);
    return { command: `"${program}" hook stop --host opencode`, argv: [program, ...args] };
  });
}

function runHookCommand(
  { command, argv: [program, ...args] }: InstalledCommand,
  host: string,
  root: string,
  ctx: Ctx,
  timeoutMs: number,
): { ok: boolean; detail: string; ms?: number } {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cp-doctor-"));
  try {
    const env: NodeJS.ProcessEnv = { ...ctx.env, HOME: ctx.home };
    delete env.CODEPLUMB_CANARY;
    delete env.CODEPLUMB_CANARY_DIR;
    const started = Date.now();
    // No shell reads the command. Windows cannot start the `sh` script behind these commands by itself, so it keeps one.
    const [file, argv] = process.platform === "win32" ? ["sh", ["-c", command]] : ([program, args] as const);
    const r = spawnSync(file, argv, {
      cwd: fs.existsSync(root) ? root : cwd,
      env,
      input: cannedStopInput(host, cwd),
      timeout: timeoutMs,
      encoding: "utf8",
    });
    const ms = Date.now() - started;
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT")
      return { ok: false, detail: `hook stop did not finish within ${timeoutMs} ms` };
    // A hook that exits without reading its input can fail the write of it with EPIPE (seen on Linux): it still ran, and
    // its exit status says how.
    const unread = (r.error as NodeJS.ErrnoException | undefined)?.code === "EPIPE" && r.status !== null;
    if (r.error && !unread) return { ok: false, detail: `hook stop could not run: ${r.error.message}` };
    if (r.status !== 0) return { ok: false, detail: `hook stop exited ${r.status ?? r.signal}` };
    return { ok: true, detail: `hook stop finished in ${ms} ms, exit 0`, ms };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/** Codex trusts a hook by hash (`[hooks.state."<key>"] trusted_hash`) once reviewed in `/hooks`. */
function codexTrust(ctx: Ctx): CheckResult {
  const dir = codexDir(ctx, ctx.project);
  const hooksFile = path.join(dir, "hooks.json");
  const config = path.join(dir, "config.toml");
  const fix = "start codex and run /hooks to review and trust the CodePlumb hooks";
  const text = readIfExists(config) ?? "";
  const trusted = [...text.matchAll(/^\s*\[hooks\.state\.("[^\n]*"|[^\]\n]*)\]/gm)].filter((m) =>
    (m[1] ?? "").includes(hooksFile),
  );
  const changed = (() => {
    try {
      return fs.statSync(hooksFile).mtimeMs > fs.statSync(config).mtimeMs;
    } catch {
      return true;
    }
  })();
  // Never reviewed: the user's step right after setup (only Codex can record trust), so doctor warns instead of failing.
  if (trusted.length === 0)
    return warn("codex", "trust", "hooks not trusted yet: Codex does not run them until you run /hooks", fix);
  if (changed) return fail("codex", "trust", "hooks changed and not re-trusted", fix);
  return pass("codex", "trust", `${trusted.length} hook(s) trusted`);
}

function grokFileChecks(ctx: Ctx): CheckResult[] {
  const [tui, agents] = grokFiles(ctx) as [string, string];
  const fix = "codeplumb setup --harness grok";
  const ours = (f: string) => hookEntries(readJson(f)).filter((e) => hasOurRaw(e.command));
  const tuiResult =
    ours(tui).length === 0
      ? fail("grok", "terminal-ui", `no CodePlumb hooks in ${tui}`, fix)
      : pass("grok", "terminal-ui", `CodePlumb hooks present in ${tui} (failClosed not applicable)`);
  const flat =
    (readJson(agents) as { hooks?: Record<string, Record<string, unknown>[]> } | undefined)?.hooks ?? {};
  const open = Object.entries(flat).flatMap(([event, list]) =>
    (Array.isArray(list) ? list : [])
      .filter((h) => typeof h.command === "string" && hasOurRaw(h.command))
      .filter((h) => h.failClosed !== true)
      .map(() => event),
  );
  const agentsResult =
    ours(agents).length === 0
      ? fail("grok", "failClosed", `no CodePlumb hooks in ${agents}`, fix)
      : open.length > 0
        ? fail("grok", "failClosed", `failClosed is not true for ${open.join(", ")} in ${agents}`, fix)
        : pass("grok", "failClosed", `failClosed is true in ${agents}`);
  return [tuiResult, agentsResult];
}

function antigravityFingerprint(ctx: Ctx): CheckResult {
  const saved = readSetupState(ctx.home).antigravity;
  const fix = "codeplumb setup --harness antigravity";
  if (!saved) return warn("antigravity", "fingerprint", "no config fingerprint recorded at setup", fix);
  if (fingerprint(saved.file) !== saved.sha256)
    return warn("antigravity", "fingerprint", `${antigravityConfigFile(ctx.home)} changed since setup`, fix);
  return pass("antigravity", "fingerprint", "config unchanged since setup");
}

const SLOW_HOOK_MS = COPILOT_HOOK_SECONDS * 1000;

/** Copilot CLI's 30 s hook timeout fails open, so a slow hook is silently skipped: warn above 5 s. */
function copilotSpeed(ctx: Ctx, found: Located, ms: number | undefined, slowMs: number): CheckResult[] {
  const out: CheckResult[] = [];
  if (ms !== undefined && ms > slowMs)
    out.push(
      warn(
        "copilot",
        "timeout",
        `hook stop took ${ms} ms; Copilot CLI's 30 s timeout fails open, keep hooks under ${COPILOT_HOOK_SECONDS} s`,
        found.fix,
      ),
    );
  else if (ms !== undefined)
    out.push(pass("copilot", "timeout", `hook stop took ${ms} ms, under ${COPILOT_HOOK_SECONDS} s`));
  const long = copilotFiles(ctx).flatMap((f) => {
    const hooks = (readJson(f) as { hooks?: Record<string, unknown> } | undefined)?.hooks ?? {};
    return Object.entries(hooks).flatMap(([event, list]) =>
      (Array.isArray(list) ? list : [])
        .filter((h): h is Record<string, unknown> => h !== null && typeof h === "object")
        .filter((h) => hasOurRaw(String(h.command ?? h.bash ?? "")))
        .filter((h) => !(typeof h.timeoutSec === "number" && h.timeoutSec <= COPILOT_HOOK_SECONDS))
        .map(() => event),
    );
  });
  if (long.length > 0)
    out.push(
      warn(
        "copilot",
        "timeoutSec",
        `no timeoutSec of ${COPILOT_HOOK_SECONDS} s or less for ${long.join(", ")}`,
        found.fix,
      ),
    );
  return out;
}

/** The MCP server must be registered where the harness reads it. */
function mcpCheck(id: "opencode" | "copilot", ctx: Ctx): CheckResult {
  const spec = id === "opencode" ? OPENCODE_SPEC : COPILOT_SPEC;
  const files =
    id === "opencode"
      ? [opencodeConfigFile(ctx, false), opencodeConfigFile(ctx, true)]
      : [copilotMcpFile(ctx, false), copilotMcpFile(ctx, true)];
  for (const f of files) {
    let node: unknown = readJson(f);
    for (const k of spec.keyPath) node = (node as Record<string, unknown> | undefined)?.[k];
    const entry = (node as Record<string, unknown> | undefined)?.codeplumb;
    if (entry !== undefined)
      return isOurServer(spec, entry)
        ? pass(id, "mcp", `codeplumb MCP server registered in ${f}`)
        : pass(id, "mcp", `codeplumb MCP server registered in ${f} (your own entry)`);
  }
  return fail(
    id,
    "mcp",
    `no codeplumb MCP server in ${files.join(" or ")}`,
    `codeplumb setup --harness ${id}`,
  );
}

/** OpenCode 2 does not run V1 plugins (https://opencode.ai/docs/migrate-v1/). */
function opencodeVersion(bin: string, ctx: Ctx): CheckResult | undefined {
  const r = spawnSync(bin, ["--version"], {
    env: { ...ctx.env, HOME: ctx.home },
    encoding: "utf8",
    timeout: 3000,
  });
  const major = /(\d+)\.\d+/.exec(r.stdout ?? "")?.[1];
  if (major === undefined || Number(major) < 2) return undefined;
  return warn(
    "opencode",
    "plugin-api",
    `OpenCode ${r.stdout.trim()} runs the new plugin API; the CodePlumb plugin targets the OpenCode 1 API and may not load`,
  );
}

/** Harnesses `codeplumb setup --project` writes project files for. */
const PROJECT_HARNESSES: ReadonlySet<HarnessId> = new Set(["codex", "grok", "opencode", "copilot"]);

/** Where `setup --project` may have run: the git root of `cwd` when inside one, and `cwd` itself. */
function projectDirs(cwd: string): string[] {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const top = r.status === 0 ? r.stdout.trim() : "";
  const dirs = top ? [top, cwd] : [cwd];
  return [...new Set(dirs.map((d) => path.resolve(d)))];
}

/** Static checks of one harness. A harness whose binary is missing is one SKIP line. */
export function checkHarness(id: HarnessId, opts: DoctorOptions): CheckResult[] {
  let ctx = opts.ctx;
  const bin = SIGNS[id].bins.map((b) => findOnPath(b, ctx.env)).find((p) => p !== undefined);
  let found = locate(ctx, id);
  // No hooks in HOME: the ones `setup --project` wrote into the current project count as installed.
  if (found.missing && !found.broken && !ctx.project && PROJECT_HARNESSES.has(id)) {
    for (const dir of projectDirs(ctx.cwd)) {
      const pctx: Ctx = { ...ctx, cwd: dir, project: true };
      const pf = locate(pctx, id);
      if (pf.missing && !pf.broken) continue;
      ctx = pctx;
      found = pf;
      break;
    }
  }
  // A hooks file that does not parse is a broken config, not an absent one: say so whether or not the binary is there.
  if (found.broken && found.broken.length > 0)
    return found.broken.map((f) =>
      fail(id, "hooks", `${f} is not valid JSON`, `repair or delete the file, then ${found.fix}`),
    );
  if (!bin && found.missing) return [skip(id, "binary", `${SIGNS[id].bins.join(" or ")} not found on PATH`)];
  const out: CheckResult[] = [
    bin
      ? pass(id, "binary", bin)
      : warn(id, "binary", "config present, binary not on PATH", `install ${SIGNS[id].bins.join(" or ")}`),
  ];
  if (found.missing) {
    out.push(fail(id, "hooks", found.missing, found.fix));
    return out;
  }
  const have = new Set(found.entries.map((e) => e.event));
  const lacking = EVENTS.filter((e) => !have.has(e));
  if (id === "opencode" && lacking.length > 0) {
    const names: Record<(typeof EVENTS)[number], keyof typeof OPENCODE_EVENTS> = {
      sessionstart: "session-start",
      posttooluse: "post-tool-use",
      stop: "stop",
    };
    for (const e of lacking)
      out.push(
        warn(
          id,
          "hooks",
          `${names[e]} not supported by OpenCode (the plugin does not handle ${OPENCODE_EVENTS[names[e]]})`,
          found.fix,
        ),
      );
    if (!have.has("stop")) return out;
  } else if (lacking.length > 0) {
    out.push(fail(id, "hooks", `missing hook(s): ${lacking.join(", ")}`, found.fix));
    return out;
  }
  if (lacking.length === 0)
    out.push(pass(id, "hooks", `session-start, post-tool-use and stop present in ${found.files.join(", ")}`));
  let missingOnPath = false;
  const programs = [...new Set(found.entries.map((e) => commandProgram(e.command)))];
  // Project hooks look `codeplumb` up on PATH and, when it is missing, print a note and exit 0 (a WARN, not a FAIL).
  if (programs.includes("codeplumb") && findOnPath("codeplumb", ctx.env) === undefined) {
    out.push(
      warn(
        id,
        "shim",
        "project hooks are installed but codeplumb is not on PATH, so they do nothing",
        "npm i -g codeplumb",
      ),
    );
    missingOnPath = true;
  }
  const gone = programs.filter(
    (p) => p !== "" && p !== "codeplumb" && !fs.existsSync(path.resolve(found.root, p)),
  );
  if (gone.length > 0) {
    out.push(fail(id, "shim", `hook program does not exist: ${gone.join(", ")}`, found.fix));
    return out;
  }
  if (missingOnPath) return out;
  out.push(pass(id, "shim", "hook programs exist"));
  // Live parts (hook run, measured Copilot time, OpenCode version) need the harness binary; file checks do not.
  let ms: number | undefined;
  if (bin) {
    const stop = found.entries.find((e) => e.event === "stop") as Entry;
    // Copilot CLI's limit is 5 s, not the 1 s of the others: run up to 5 s past that and warn on a slow one.
    const slowMs = opts.slowHookMs ?? SLOW_HOOK_MS;
    const limit = id === "copilot" ? slowMs + 5000 : (opts.hookTimeoutMs ?? HOOK_TIMEOUT_MS);
    // The command text comes from a file that may be part of a cloned repository: run it only when it is ours.
    const own = installedStopCommands(ctx, id, found.root).find((c) => c.command === stop.command.trim());
    if (found.fromProject) {
      out.push(
        warn(
          id,
          "hook-run",
          "hook stop not run: the plugin is inside or registered by the project",
          found.fix,
        ),
      );
    } else if (own) {
      const r = runHookCommand(own, HOST_OF[id], found.root, ctx, limit);
      ms = r.ms;
      out.push(r.ok ? pass(id, "hook-run", r.detail) : fail(id, "hook-run", r.detail, found.fix));
    } else {
      const plugin = id === "claude" || id === "antigravity";
      out.push(
        warn(
          id,
          "hook-run",
          `hook stop not run: the command is not the one CodePlumb installs (${cleanUntrustedText(stop.command, 80)})`,
          plugin ? `reinstall the plugin: ${found.fix}` : `run ${found.fix} to reinstall the hooks`,
        ),
      );
    }
  } else out.push(skip(id, "hook-run", "binary not on PATH"));
  if (id === "copilot") out.push(...copilotSpeed(ctx, found, ms, opts.slowHookMs ?? SLOW_HOOK_MS));
  if (id === "copilot" || id === "opencode") out.push(mcpCheck(id, ctx));
  if (id === "opencode" && bin) {
    const v = opencodeVersion(bin, ctx);
    if (v) out.push(v);
  }
  if (id === "codex") out.push(codexTrust(ctx));
  if (id === "grok") out.push(...grokFileChecks(ctx));
  if (id === "antigravity") out.push(antigravityFingerprint(ctx));
  return out;
}

export function runStaticChecks(ids: readonly HarnessId[], opts: DoctorOptions): CheckResult[] {
  return ids.flatMap((id) => checkHarness(id, opts));
}
