import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ANTIGRAVITY_INSTALL, antigravityPluginInstalled } from "../setup/antigravity.js";
import { CLAUDE_INSTALL, claudePluginInstalled } from "../setup/claude.js";
import { codexDir } from "../setup/codex.js";
import { findOnPath, SIGNS } from "../setup/detect.js";
import { type Ctx, readIfExists } from "../setup/files.js";
import type { HarnessId } from "../setup/index.js";
import { antigravityConfigFile, fingerprint, readSetupState } from "../setup/state.js";
import { type CheckResult, fail, pass, skip, warn } from "./report.js";

/** Harnesses that appear as SKIP until F-12 adds them. */
export const LATER_HARNESSES = ["opencode", "copilot"] as const;

export interface DoctorOptions {
  ctx: Ctx;
  /** A hook command must finish within this many ms. */
  hookTimeoutMs?: number;
}

export const HOOK_TIMEOUT_MS = 1000;
const EVENTS = ["sessionstart", "posttooluse", "stop"] as const;

interface Entry {
  event: string;
  command: string;
}

const normEvent = (key: string): string => key.toLowerCase().replace(/[^a-z]/g, "");

/** Every `command` string in a hooks document, with the nearest ancestor key that names a hook event. */
export function hookEntries(doc: unknown): Entry[] {
  const out: Entry[] = [];
  const walk = (v: unknown, event: string | undefined): void => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x, event);
      return;
    }
    if (v === null || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (typeof o.command === "string" && event) out.push({ event, command: o.command });
    for (const [k, x] of Object.entries(o)) {
      const e = normEvent(k);
      walk(x, (EVENTS as readonly string[]).includes(e) ? e : event);
    }
  };
  walk(doc, undefined);
  return out;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readIfExists(file) ?? "");
  } catch {
    return undefined;
  }
}

/** The program a hook command runs: its first quoted word, else its first word. */
export function commandProgram(command: string): string {
  const m = /^\s*"([^"]+)"/.exec(command) ?? /^\s*(\S+)/.exec(command);
  return m?.[1] ?? "";
}

interface Located {
  /** Hook entries found (empty when none). */
  entries: Entry[];
  /** Directory commands run from and relative programs resolve against. */
  root: string;
  files: string[];
  /** Why nothing was found. */
  missing?: string;
  fix: string;
}

const ours = (e: Entry): boolean => e.command.includes("codeplumb");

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

function antigravityHooks(ctx: Ctx): Located {
  const fix = ANTIGRAVITY_INSTALL;
  const cfg = path.join(ctx.home, ".gemini", "config");
  const roots = [
    path.join(cfg, "plugins", "codeplumb"),
    path.join(ctx.cwd, ".agents", "plugins", "codeplumb"),
  ];
  for (const f of [path.join(cfg, "plugins.json"), path.join(ctx.cwd, ".agents", "plugins.json")]) {
    const doc = readJson(f) as { entries?: { path?: unknown }[] } | undefined;
    for (const e of doc?.entries ?? []) {
      if (typeof e.path === "string") roots.push(path.join(e.path, "plugin"), e.path);
    }
  }
  for (const root of roots) {
    const file = path.join(root, "hooks.json");
    const entries = hookEntries(readJson(file)).filter(ours);
    if (entries.length) return { entries, root, files: [file], fix };
  }
  return {
    entries: [],
    root: ctx.cwd,
    files: [],
    fix,
    missing: antigravityPluginInstalled(ctx)
      ? "plugin registered but its hooks.json was not found"
      : "the CodePlumb plugin is not registered",
  };
}

function shimHooks(ctx: Ctx, files: string[], id: HarnessId): Located {
  const entries = files.flatMap((f) =>
    hookEntries(readJson(f)).filter((e) => e.command.includes(".codeplumb/bin/codeplumb")),
  );
  return {
    entries,
    root: ctx.cwd,
    files,
    fix: `codeplumb setup --harness ${id}`,
    missing: entries.length ? undefined : `no CodePlumb hooks in ${files.join(" or ")}`,
  };
}

const grokFiles = (ctx: Ctx): string[] => {
  const base = ctx.project ? ctx.cwd : ctx.home;
  return [path.join(base, ".grok", "hooks", "codeplumb.json"), path.join(base, ".cursor", "hooks.json")];
};

function locate(ctx: Ctx, id: HarnessId): Located {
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
};

/** A Stop input each host's parser accepts; `continuationActive` is true so no re-prompt can start. */
export function cannedStopInput(host: string, cwd: string): string {
  if (host === "antigravity")
    return JSON.stringify({ conversationId: "doctor", cwd, continuationActive: true });
  if (host === "grok")
    return JSON.stringify({ sessionId: "doctor", hookEventName: "Stop", cwd, loopCount: 1 });
  return JSON.stringify({ session_id: "doctor", cwd, hook_event_name: "Stop", stop_hook_active: true });
}

function runHookCommand(
  command: string,
  host: string,
  root: string,
  ctx: Ctx,
  timeoutMs: number,
): { ok: boolean; detail: string } {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cp-doctor-"));
  try {
    const env: NodeJS.ProcessEnv = { ...ctx.env, HOME: ctx.home };
    delete env.CODEPLUMB_CANARY;
    delete env.CODEPLUMB_CANARY_DIR;
    const started = Date.now();
    const r = spawnSync("sh", ["-c", command], {
      cwd: fs.existsSync(root) ? root : cwd,
      env,
      input: cannedStopInput(host, cwd),
      timeout: timeoutMs,
      encoding: "utf8",
    });
    const ms = Date.now() - started;
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT")
      return { ok: false, detail: `hook stop did not finish within ${timeoutMs} ms` };
    if (r.error) return { ok: false, detail: `hook stop could not run: ${r.error.message}` };
    if (r.status !== 0) return { ok: false, detail: `hook stop exited ${r.status ?? r.signal}` };
    return { ok: true, detail: `hook stop finished in ${ms} ms, exit 0` };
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
  if (trusted.length === 0 || changed)
    return fail("codex", "trust", "hooks changed and not re-trusted", `${fix}`);
  return pass("codex", "trust", `${trusted.length} hook(s) trusted`);
}

function grokFailClosed(ctx: Ctx): CheckResult {
  const file = grokFiles(ctx)[1] as string;
  const mine = hookEntries(readJson(file)).filter((e) => e.command.includes(".codeplumb/bin/codeplumb"));
  const flat =
    (readJson(file) as { hooks?: Record<string, Record<string, unknown>[]> } | undefined)?.hooks ?? {};
  const open = Object.entries(flat).flatMap(([event, list]) =>
    (Array.isArray(list) ? list : [])
      .filter((h) => typeof h.command === "string" && h.command.includes(".codeplumb/bin/codeplumb"))
      .filter((h) => h.failClosed !== true)
      .map(() => event),
  );
  if (mine.length === 0)
    return fail("grok", "failClosed", `no CodePlumb hooks in ${file}`, "codeplumb setup --harness grok");
  if (open.length > 0)
    return fail(
      "grok",
      "failClosed",
      `failClosed is not true for ${open.join(", ")} in ${file}`,
      "codeplumb setup --harness grok",
    );
  return pass("grok", "failClosed", "failClosed is true");
}

function antigravityFingerprint(ctx: Ctx): CheckResult {
  const saved = readSetupState(ctx.home).antigravity;
  const fix = "codeplumb setup --harness antigravity";
  if (!saved) return warn("antigravity", "fingerprint", "no config fingerprint recorded at setup", fix);
  if (fingerprint(saved.file) !== saved.sha256)
    return warn("antigravity", "fingerprint", `${antigravityConfigFile(ctx.home)} changed since setup`, fix);
  return pass("antigravity", "fingerprint", "config unchanged since setup");
}

/** Static checks of one harness. A harness whose binary is missing is one SKIP line. */
export function checkHarness(id: HarnessId, opts: DoctorOptions): CheckResult[] {
  const { ctx } = opts;
  const bin = SIGNS[id].bins.map((b) => findOnPath(b, ctx.env)).find((p) => p !== undefined);
  if (!bin) return [skip(id, "binary", `${SIGNS[id].bins.join(" or ")} not found on PATH`)];
  const out: CheckResult[] = [pass(id, "binary", bin)];
  const found = locate(ctx, id);
  if (found.missing) {
    out.push(fail(id, "hooks", found.missing, found.fix));
    return out;
  }
  const have = new Set(found.entries.map((e) => e.event));
  const lacking = EVENTS.filter((e) => !have.has(e));
  if (lacking.length > 0) {
    out.push(fail(id, "hooks", `missing hook(s): ${lacking.join(", ")}`, found.fix));
    return out;
  }
  out.push(pass(id, "hooks", `session-start, post-tool-use and stop present in ${found.files.join(", ")}`));
  const gone = [...new Set(found.entries.map((e) => commandProgram(e.command)))].filter(
    (p) => p !== "" && !fs.existsSync(path.resolve(found.root, p)),
  );
  if (gone.length > 0) {
    out.push(fail(id, "shim", `hook program does not exist: ${gone.join(", ")}`, found.fix));
    return out;
  }
  out.push(pass(id, "shim", "hook programs exist"));
  const stop = found.entries.find((e) => e.event === "stop") as Entry;
  const r = runHookCommand(stop.command, HOST_OF[id], found.root, ctx, opts.hookTimeoutMs ?? HOOK_TIMEOUT_MS);
  out.push(r.ok ? pass(id, "hook-run", r.detail) : fail(id, "hook-run", r.detail, found.fix));
  if (id === "codex") out.push(codexTrust(ctx));
  if (id === "grok") out.push(grokFailClosed(ctx));
  if (id === "antigravity") out.push(antigravityFingerprint(ctx));
  return out;
}

export function runStaticChecks(ids: readonly HarnessId[], opts: DoctorOptions): CheckResult[] {
  return [
    ...ids.flatMap((id) => checkHarness(id, opts)),
    ...LATER_HARNESSES.map((h) => skip(h, "all", "not supported yet")),
  ];
}
