import fs from "node:fs";
import path from "node:path";
import { isRecordedMcp } from "./state.js";

/** Where a harness config lives and what to write there. */
export interface Ctx {
  /** HOME the user-level config lives under. */
  home: string;
  /** Project root for `--project`. */
  cwd: string;
  project: boolean;
  /** Absolute path of the `~/.codeplumb/bin/codeplumb` shim the user-level hooks call (project hooks call `codeplumb` from PATH). */
  shim: string;
  env: NodeJS.ProcessEnv;
}

/** What one harness's setup plans: file changes plus lines for the user. */
export interface Plan {
  changes: Change[];
  notes: string[];
}

/** One planned file change. `after` undefined deletes the file. */
export interface Change {
  file: string;
  before: string | undefined;
  after: string | undefined;
  /** Set on a JSON MCP change: setup added (or uninstall removes) our `codeplumb` entry in this file. */
  mcp?: true;
}

export const BACKUP_SUFFIX = ".codeplumb.bak";
export const TOML_START = "# >>> codeplumb >>>";
export const TOML_END = "# <<< codeplumb <<<";
/** A hook command is ours when it calls the shim's `hook` subcommand. */
export const HOOK_MARKER = '.codeplumb/bin/codeplumb" hook ';

export function readIfExists(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** A change, or undefined when the file already holds `after`. */
export function change(file: string, after: string | undefined): Change | undefined {
  const before = readIfExists(file);
  return before === after ? undefined : { file, before, after };
}

/** Backs the file up to `<file>.codeplumb.bak` before its first edit, then writes (or deletes) it. */
export function applyChange(c: Change): void {
  const bak = c.file + BACKUP_SUFFIX;
  if (c.before !== undefined && !fs.existsSync(bak)) fs.writeFileSync(bak, c.before);
  if (c.after === undefined) {
    fs.rmSync(c.file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(c.file), { recursive: true });
  fs.writeFileSync(c.file, c.after);
}

/**
 * After an uninstall removed our entries from `file`: delete its backup whatever the bytes are. The file may
 * hold edits the user (or the harness, as Codex's trust entry) made since, and the backup is never restored over them.
 */
export function dropBackup(file: string): void {
  fs.rmSync(file + BACKUP_SUFFIX, { force: true });
}

/** True when the text holds nothing of ours: no shim path, no TOML block, no `"codeplumb"` key. */
export function holdsNothingOfOurs(text: string): boolean {
  return !hasOurRaw(text) && !text.includes(TOML_START) && !text.includes('"codeplumb"');
}

/** Drops the backup of a file uninstall had nothing to remove from, when the file is gone or holds nothing of ours. */
export function dropStaleBackup(file: string): void {
  const text = readIfExists(file);
  if (text === undefined || holdsNothingOfOurs(text)) dropBackup(file);
}

/** The user's original bytes when `after` says the same thing as the backup, else `after`. */
function preferBackup(file: string, after: string, same: (a: string, b: string) => boolean): string {
  const saved = readIfExists(file + BACKUP_SUFFIX);
  return saved !== undefined && same(after, saved) ? saved : after;
}

/** `"<shim>" hook <name> --host <host>`: the call every host hook makes. */
export function hookCommand(ctx: Pick<Ctx, "shim" | "project">, name: string, host: string): string {
  return ctx.project ? projectHookCommand(name, host) : `"${ctx.shim}" hook ${name} --host ${host}`;
}

/** Project hooks run `codeplumb` from PATH, never a home path; the exit code of a found `codeplumb` passes through (2 blocks). */
export const PROJECT_HOOK_MARKER = "exec codeplumb hook ";
/** One-line note a project hook prints (to stderr) when `codeplumb` is not on PATH. It holds no single quote. */
export const MISSING_NOTE =
  "codeplumb: not found on PATH, so this hook did nothing; install it with: npm i -g codeplumb";

export function projectHookCommand(name: string, host: string): string {
  // The note is quoted with single quotes in a shell snippet, so it must hold none.
  if (MISSING_NOTE.includes("'")) throw new Error("MISSING_NOTE must not contain a single quote");
  return `command -v codeplumb >/dev/null 2>&1 || { echo '${MISSING_NOTE}' >&2; exit 0; }; ${PROJECT_HOOK_MARKER}${name} --host ${host}`;
}

/** Raw-text fragments that mark a file as holding a hook of ours (user level shim path, or the project PATH call). */
export const OUR_RAW_MARKERS = [".codeplumb/bin/codeplumb", PROJECT_HOOK_MARKER] as const;
export const hasOurRaw = (text: string): boolean => OUR_RAW_MARKERS.some((m) => text.includes(m));

export const isOurCommand = (command: unknown): boolean =>
  typeof command === "string" && (command.includes(HOOK_MARKER) || command.includes(PROJECT_HOOK_MARKER));

// --- TOML: a delimited block, no parser ---

const blockRe = new RegExp(`\\n?${TOML_START}[\\s\\S]*?${TOML_END}\\n?`);

export function stripTomlBlock(text: string): string {
  return text.replace(blockRe, (m) => (m.startsWith("\n") && m.endsWith("\n") ? "\n" : ""));
}

/** Text with our block appended (or replaced). Empty when the file would hold nothing else. */
export function withTomlBlock(text: string | undefined, body: string): string {
  const base = stripTomlBlock(text ?? "");
  const block = `${TOML_START}\n${body.trimEnd()}\n${TOML_END}\n`;
  if (base.trim() === "") return block;
  return `${base.replace(/\n*$/, "\n")}\n${block}`;
}

/** True when the user already registered the server themselves, outside our block. */
export function hasTomlServer(text: string | undefined, name: string): boolean {
  return new RegExp(`^\\s*\\[mcp_servers\\.(?:"?${name}"?)\\]`, "m").test(stripTomlBlock(text ?? ""));
}

export function mcpTomlBody(): string {
  return `[mcp_servers.codeplumb]\ncommand = "npx"\nargs = ["-y", "codeplumb", "mcp"]`;
}

/** The TOML change for a config file: add the MCP block, or none when the user has the server already. */
export function planTomlMcp(file: string): Change | undefined {
  const before = readIfExists(file);
  if (hasTomlServer(before, "codeplumb")) return undefined;
  return change(file, withTomlBlock(before, mcpTomlBody()));
}

/** `strip` removes more of ours from the text outside the block (Codex's trust entry). */
export function removeTomlMcp(file: string, strip: (text: string) => string = (t) => t): Change | undefined {
  const before = readIfExists(file);
  if (before === undefined) return undefined;
  const after = strip(before.includes(TOML_START) ? stripTomlBlock(before) : before);
  if (after === before) return undefined;
  if (after.trim() === "" && !fs.existsSync(file + BACKUP_SUFFIX)) return { file, before, after: undefined };
  return { file, before, after: preferBackup(file, after, (a, b) => a.trimEnd() === b.trimEnd()) };
}

// --- JSON hooks ---

export interface HookEntry {
  matcher?: string;
  hooks: Record<string, unknown>[];
}
export type HooksFile = Record<string, unknown> & { hooks?: Record<string, HookEntry[]> };

export function parseJsonObject(file: string, text: string | undefined): HooksFile {
  if (text === undefined || text.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; fix it and run setup again`);
  }
  if (v === null || typeof v !== "object" || Array.isArray(v))
    throw new Error(`${file} is not a JSON object`);
  return v as HooksFile;
}

/** Removes our handlers (and entries left empty) from a hooks map. */
export function stripOurHooks(hooks: Record<string, HookEntry[]> | undefined): Record<string, HookEntry[]> {
  const out: Record<string, HookEntry[]> = {};
  for (const [event, entries] of Object.entries(hooks ?? {})) {
    if (!Array.isArray(entries)) {
      out[event] = entries;
      continue;
    }
    const kept = entries
      .map((e) => ({ ...e, hooks: (e.hooks ?? []).filter((h) => !isOurCommand(h.command)) }))
      .filter((e) => e.hooks.length > 0);
    if (kept.length > 0) out[event] = kept;
  }
  return out;
}

export const stringify = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;

/** Merges our entries into a hooks file, keeping every other key and every user hook. Idempotent. */
export function mergeHooksFile(
  file: string,
  ours: Record<string, HookEntry>,
  extra: Record<string, unknown> = {},
): Change | undefined {
  const before = readIfExists(file);
  const doc = parseJsonObject(file, before);
  const hooks = stripOurHooks(doc.hooks);
  for (const [event, entry] of Object.entries(ours)) hooks[event] = [...(hooks[event] ?? []), entry];
  return change(file, stringify({ ...extra, ...doc, hooks }));
}

/**
 * Uninstall parses user files setup may never have touched. A file whose raw text lacks our shim path
 * holds none of our hooks (the raw text escapes the quotes of HOOK_MARKER, so match the path alone), and
 * a malformed one is warned about and left alone rather than aborting the uninstall.
 */
function parseForRemoval(file: string, before: string): HooksFile | undefined {
  if (!hasOurRaw(before)) return undefined;
  try {
    return parseJsonObject(file, before);
  } catch (err) {
    process.stderr.write(`warning: skipping ${file}: ${err instanceof Error ? err.message : String(err)}\n`);
    return undefined;
  }
}

/** Removes our entries from a shared hooks file; deletes it when nothing else is left and we created it. */
export function removeHooksFile(file: string): Change | undefined {
  const before = readIfExists(file);
  if (before === undefined) return undefined;
  const doc = parseForRemoval(file, before);
  if (!doc) return undefined;
  const hooks = stripOurHooks(doc.hooks);
  if (JSON.stringify(hooks) === JSON.stringify(doc.hooks ?? {})) return undefined;
  const { hooks: _drop, ...rest } = doc;
  const next = Object.keys(hooks).length > 0 ? { ...rest, hooks } : rest;
  const onlyVersion = Object.keys(next).every((k) => k === "version");
  const hasBackup = fs.existsSync(file + BACKUP_SUFFIX);
  if (onlyVersion && !hasBackup) return { file, before, after: undefined };
  const same = (a: string, b: string): boolean => {
    try {
      return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
    } catch {
      return false;
    }
  };
  return { file, before, after: preferBackup(file, stringify(next), same) };
}

// --- flat hooks (Grok Agents Window, Cursor layout: `{ version, hooks: { event: [{ command, ... }] } }`) ---

export type FlatHooks = Record<string, Record<string, unknown>[]>;

function stripFlat(hooks: unknown): FlatHooks {
  const out: FlatHooks = {};
  const src = hooks !== null && typeof hooks === "object" ? (hooks as FlatHooks) : {};
  for (const [event, list] of Object.entries(src)) {
    if (!Array.isArray(list)) {
      out[event] = list;
      continue;
    }
    const kept = list.filter((h) => !isOurCommand(h.command ?? h.bash));
    if (kept.length > 0) out[event] = kept;
  }
  return out;
}

export function mergeFlatHooksFile(file: string, ours: FlatHooks): Change | undefined {
  const doc = parseJsonObject(file, readIfExists(file));
  const hooks = stripFlat(doc.hooks);
  for (const [event, list] of Object.entries(ours)) hooks[event] = [...(hooks[event] ?? []), ...list];
  return change(file, stringify({ version: 1, ...doc, hooks }));
}

export function removeFlatHooksFile(file: string): Change | undefined {
  const before = readIfExists(file);
  if (before === undefined) return undefined;
  const doc = parseForRemoval(file, before);
  if (!doc) return undefined;
  const hooks = stripFlat(doc.hooks);
  if (JSON.stringify(hooks) === JSON.stringify(doc.hooks ?? {})) return undefined;
  const { hooks: _drop, ...rest } = doc;
  const next = Object.keys(hooks).length > 0 ? { ...rest, hooks } : rest;
  if (Object.keys(next).every((k) => k === "version") && !fs.existsSync(file + BACKUP_SUFFIX))
    return { file, before, after: undefined };
  const same = (a: string, b: string): boolean => {
    try {
      return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
    } catch {
      return false;
    }
  };
  return { file, before, after: preferBackup(file, stringify(next), same) };
}

// --- JSON MCP registration (OpenCode `opencode.json`, Copilot CLI `mcp-config.json`) ---

/** Where a JSON config keeps MCP servers and what our entry looks like. */
export interface McpJsonSpec {
  /** Object path to the servers map, e.g. `["mcp"]` or `["mcpServers"]`. */
  keyPath: string[];
  server: Record<string, unknown>;
  /** Keys written only when the file is created (kept when it is all that is left on uninstall). */
  seed?: Record<string, unknown>;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** True when `entry` is the server setup writes: the same npx command line, whatever else the user added. */
export function isOurServer(spec: McpJsonSpec, entry: unknown): boolean {
  if (!isObject(entry)) return false;
  const ours = spec.server;
  const launch = (o: Record<string, unknown>): string => JSON.stringify([o.command, o.args ?? null]);
  return launch(entry) === launch(ours);
}

function serversOf(doc: Record<string, unknown>, keyPath: string[]): Record<string, unknown> | undefined {
  let cur: unknown = doc;
  for (const k of keyPath) {
    if (!isObject(cur)) return undefined;
    cur = cur[k];
  }
  return isObject(cur) ? cur : undefined;
}

/** The change that registers `codeplumb` in a JSON config, or none when it is there or the user has their own. */
export function planJsonMcp(file: string, spec: McpJsonSpec): Change | undefined {
  const before = readIfExists(file);
  const doc = parseJsonObject(file, before) as Record<string, unknown>;
  const existing = serversOf(doc, spec.keyPath)?.codeplumb;
  if (existing !== undefined && !isOurServer(spec, existing)) return undefined;
  const next: Record<string, unknown> = before === undefined ? { ...spec.seed, ...doc } : { ...doc };
  let cur = next;
  for (const k of spec.keyPath) {
    const child = isObject(cur[k]) ? { ...(cur[k] as Record<string, unknown>) } : {};
    cur[k] = child;
    cur = child;
  }
  cur.codeplumb = spec.server;
  const c = change(file, stringify(next));
  return c && existing === undefined ? { ...c, mcp: true } : c;
}

/** True when a backup exists and the user's original file had no entry of ours: setup added it. */
function backupLacksServer(file: string, spec: McpJsonSpec): boolean {
  const saved = readIfExists(file + BACKUP_SUFFIX);
  if (saved === undefined) return false;
  try {
    const doc = parseJsonObject(file, saved) as Record<string, unknown>;
    return serversOf(doc, spec.keyPath)?.codeplumb === undefined;
  } catch {
    return false;
  }
}

/** Removes our `codeplumb` server, only when setup added it (recorded in the setup state, or a backup shows the user lacked it); leaves files without our entry (or malformed ones) alone. */
export function removeJsonMcp(
  file: string,
  spec: McpJsonSpec,
  home: string,
  cwd?: string,
): Change | undefined {
  const before = readIfExists(file);
  if (before === undefined || !before.includes("codeplumb")) return undefined;
  let doc: Record<string, unknown>;
  try {
    doc = parseJsonObject(file, before) as Record<string, unknown>;
  } catch (err) {
    process.stderr.write(`warning: skipping ${file}: ${err instanceof Error ? err.message : String(err)}\n`);
    return undefined;
  }
  if (!isOurServer(spec, serversOf(doc, spec.keyPath)?.codeplumb)) return undefined;
  if (!isRecordedMcp(home, file, cwd) && !backupLacksServer(file, spec)) return undefined;
  const drop = (obj: Record<string, unknown>, keys: string[]): Record<string, unknown> => {
    const [head, ...rest] = keys;
    const { [head as string]: child, ...others } = obj;
    if (!isObject(child)) return others;
    const inner = rest.length === 0 ? (({ codeplumb: _c, ...o }) => o)(child) : drop(child, rest);
    return Object.keys(inner).length > 0 ? { ...others, [head as string]: inner } : others;
  };
  const next = drop(doc, spec.keyPath);
  const seedKeys = Object.keys(spec.seed ?? {});
  if (Object.keys(next).every((k) => seedKeys.includes(k)) && !fs.existsSync(file + BACKUP_SUFFIX))
    return { file, before, after: undefined, mcp: true };
  const same = (a: string, b: string): boolean => {
    try {
      return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
    } catch {
      return false;
    }
  };
  return { file, before, after: preferBackup(file, stringify(next), same), mcp: true };
}
