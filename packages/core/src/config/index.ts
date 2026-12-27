import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import picomatch from "picomatch";
import { z } from "zod";
import { loadIgnores } from "../ignore/load.js";
import { globRefusal } from "../ignore/validate.js";
import type { CodePlumbPaths } from "../paths/index.js";

const TASK_NAMES = [
  "describe.init",
  "describe.sync",
  "describe.precommit",
  "describe.retry",
  "overview",
  "explain",
  "recipe.draft",
  "recipe.review",
] as const;

const RouteSchema = z.object({
  model: z.enum(["haiku", "sonnet", "opus"]),
  effort: z.enum(["low", "medium", "high"]),
});

/** A team server URL: https, or http for localhost and 127.0.0.1 only (spec section 5). */
export function isTeamServerUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

const TeamSchema = z.object({
  server: z.string().refine(isTeamServerUrl, "must be an https URL (http only for localhost and 127.0.0.1)"),
  org: z.string().min(1),
  upload: z
    .object({
      descriptions: z.boolean().default(true),
      working: z.boolean().default(false),
      /**
       * Whether a `main` upload may carry how many uses each forbid rule still has (spec section 20, rule-use records).
       * Off unless a config file of this machine sets it with `codeplumb config set team.upload.counts true`, or the
       * upload is run with `--rule-uses`. The rule ids are text a team wrote, and they are uploaded.
       */
      counts: z.boolean().default(false),
    })
    .default({ descriptions: true, working: false, counts: false }),
  /** What the hooks say about the team. `lines: false` turns off the Stop note's team line (spec section 14). */
  hook: z.object({ lines: z.boolean().default(true) }).default({ lines: true }),
  /**
   * Whether this machine may send its monthly local drift counts (spec section 5). Off unless a config file of this
   * machine sets it with `codeplumb config set team.counts true`; no environment variable or flag turns it on.
   */
  counts: z.boolean().default(false),
  /**
   * Whether `codeplumb changes`, `codeplumb_changes` and the Action's pull request comment may ask the team server
   * which other repositories call or serve this repository's endpoints (spec section 11). On unless set to `false`
   * with `codeplumb config set team.crossRepo false`; the environment variable `CODEPLUMB_CROSS_REPO` also turns it off when it is `off`, `false`, `no`, `n`, `0`, `disable`, `disabled` or `none` (any case).
   */
  crossRepo: z.boolean().default(true),
  /**
   * Whether the MCP server offers `codeplumb_origin_upload` (spec section 15). On unless set to `false` with
   * `codeplumb config set team.originUpload false`; the server reads it at start and the tool again on each call.
   */
  originUpload: z.boolean().default(true),
});

export const CodePlumbConfigSchema = z.object({
  precommit: z.object({
    mode: z.enum(["off", "timeboxed", "strict"]),
    budgetMs: z.number().int().nonnegative(),
    maxFunctions: z.number().int().nonnegative(),
  }),
  routing: z.object({
    "describe.init": RouteSchema,
    "describe.sync": RouteSchema,
    "describe.precommit": RouteSchema,
    "describe.retry": RouteSchema,
    overview: RouteSchema,
    explain: RouteSchema,
    "recipe.draft": RouteSchema,
    "recipe.review": RouteSchema,
  }),
  exclude: z.array(z.string()),
  /** Globs of the committed `.codeplumb/ignore.json`; set by `loadConfig`, not read from config files (spec section 5). */
  ignored: z.array(z.string()).optional(),
  workspaces: z.object({
    overrides: z.record(z.string(), z.object({ kind: z.enum(["app", "package"]).optional() })),
  }),
  duplicates: z.object({
    mode: z.enum(["warn", "block"]),
    ignore: z.array(z.string()),
    thresholds: z.object({
      nearJaccard: z.number().min(0).max(1),
      nearTokenJaccard: z.number().min(0).max(1),
      codeVectorTokenJaccard: z.number().min(0).max(1),
      codeVector: z.number().min(0).max(1),
      semantic: z.number().min(0).max(1),
    }),
  }),
  /** Recipe lifecycle (spec section 5): only approved rules apply; the gate's match floor; the review sample size. */
  recipes: z.object({
    requireApproval: z.boolean(),
    minMatches: z.number().int().nonnegative(),
    reviewSample: z.number().int().nonnegative(),
  }),
  /** The turn-end suppression check (spec section 14): `base` is the ref it compares against (default: the merge-base with the default branch). */
  check: z.object({ base: z.string().min(1).optional() }).optional(),
  backlogReminderThreshold: z.number().int().nonnegative(),
  renameSuggestions: z.boolean(),
  worker: z.object({ binary: z.string().min(1).optional() }).optional(),
  precise: z
    .object({
      mode: z.enum(["auto", "off"]).optional(),
      scip: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
      timeoutMs: z.number().int().positive().optional(),
      maxHeapMb: z.number().int().min(1024).max(65536).optional(),
      concurrency: z.number().int().min(1).max(64).optional(),
      shardFiles: z.number().int().min(1).optional(),
      goos: z.array(z.string().regex(/^[a-z0-9]+$/)).optional(),
    })
    .optional(),
  /** Absent means no team: every command behaves as it did before teams (spec section 5). */
  team: TeamSchema.optional(),
});

export type TaskName = (typeof TASK_NAMES)[number];
export type CodePlumbConfig = z.infer<typeof CodePlumbConfigSchema>;

type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/** Spec section 5 built-in excludes. "Everything git ignores" is handled by discovery, not here. */
export const BUILTIN_EXCLUDES: readonly string[] = [
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".output",
  ".turbo",
  ".vercel",
  ".wrangler",
  "coverage",
  "**/*.d.ts",
  "**/*.gen.ts",
  "**/routeTree.gen.ts",
  ".claude/worktrees",
  ".env*",
  "*.pem",
  "*.key",
  "*.p12",
  "id_rsa*",
  ".npmrc",
  "credentials*",
  "secrets*",
  "*.tfvars",
];

const matcherCache = new Map<string, (s: string) => boolean>();
function matcher(pattern: string, nocase = false): (s: string) => boolean {
  const key = `${nocase ? "i" : "s"}:${pattern}`;
  let m = matcherCache.get(key);
  if (!m) {
    m = picomatch(pattern, { dot: true, nocase });
    matcherCache.set(key, m);
  }
  return m;
}

/**
 * A pattern matches a path when it matches the path itself, any ancestor directory
 * (so `dist` excludes everything below it), or, for slash-free patterns, any single
 * path segment (so `dist` and `secrets*` match at any depth).
 */
export function matchesAny(patterns: readonly string[], p: string, nocase = false): boolean {
  const segments = p.split("/");
  const prefixes: string[] = [];
  for (let i = 1; i <= segments.length; i++) prefixes.push(segments.slice(0, i).join("/"));
  for (const pattern of patterns) {
    const m = matcher(pattern, nocase);
    if (prefixes.some((pre) => m(pre))) return true;
    if (!pattern.includes("/") && segments.some((s) => m(s))) return true;
  }
  return false;
}

/** The built-in settings, with no file of this machine applied. */
export function defaultConfig(): CodePlumbConfig {
  return CodePlumbConfigSchema.parse(defaults());
}

function defaults(): CodePlumbConfig {
  return {
    precommit: { mode: "off", budgetMs: 20000, maxFunctions: 50 },
    routing: {
      "describe.init": { model: "haiku", effort: "low" },
      "describe.sync": { model: "haiku", effort: "low" },
      "describe.precommit": { model: "haiku", effort: "low" },
      "describe.retry": { model: "sonnet", effort: "low" },
      overview: { model: "sonnet", effort: "low" },
      explain: { model: "sonnet", effort: "medium" },
      "recipe.draft": { model: "sonnet", effort: "medium" },
      "recipe.review": { model: "sonnet", effort: "medium" },
    },
    exclude: [],
    workspaces: { overrides: {} },
    duplicates: {
      mode: "warn",
      ignore: [],
      thresholds: {
        nearJaccard: 0.85,
        nearTokenJaccard: 0.75,
        codeVector: 0.98,
        codeVectorTokenJaccard: 0.5,
        semantic: 0.6,
      },
    },
    recipes: { requireApproval: true, minMatches: 2, reviewSample: 10 },
    backlogReminderThreshold: 100,
    renameSuggestions: false,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Objects merge recursively; arrays and scalars replace. Inputs are not mutated. */
function deepMerge(base: unknown, over: unknown): unknown {
  if (isPlainObject(base) && isPlainObject(over)) {
    const out: Record<string, unknown> = { ...base };
    for (const [k, v] of Object.entries(over)) {
      out[k] = k in base ? deepMerge(base[k], v) : v;
    }
    return out;
  }
  return over;
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return undefined; // missing file is not an error
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) throw new Error("config must be a JSON object");
  return parsed;
}

function applyLayer(file: string, prev: CodePlumbConfig): CodePlumbConfig {
  try {
    const layer = readJsonObject(file);
    if (!layer) return prev;
    const result = CodePlumbConfigSchema.safeParse(deepMerge(prev, layer));
    if (!result.success) throw new Error(result.error.message);
    return result.data;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`codeplumb: ignoring invalid config ${file}: ${msg}\n`);
    return prev;
  }
}

/** defaults <- global <- project. Invalid layers are skipped with a stderr warning. */
export function loadConfig(p: CodePlumbPaths): CodePlumbConfig {
  const base = CodePlumbConfigSchema.parse(defaults());
  const { ignored: _fromFile, ...config } = applyLayer(p.configPath, applyLayer(p.globalConfigPath, base));
  if (!p.root) return config;
  const ignored = loadIgnores(p.root)
    .ignores.entries.map((e) => e.glob)
    .filter((g) => globRefusal(g) === null);
  return ignored.length > 0 ? { ...config, ignored } : config;
}

/** Merge `patch` into the project config file (validated, written atomically). Returns the effective config. */
export function saveProjectConfig(p: CodePlumbPaths, patch: DeepPartial<CodePlumbConfig>): CodePlumbConfig {
  let existing: Record<string, unknown> = {};
  try {
    existing = readJsonObject(p.configPath) ?? {};
  } catch {
    existing = {}; // unreadable project file is replaced by the validated patch
  }
  const nextProject = deepMerge(existing, patch);

  const base = applyLayer(p.globalConfigPath, CodePlumbConfigSchema.parse(defaults()));
  const result = CodePlumbConfigSchema.safeParse(deepMerge(base, nextProject));
  if (!result.success) {
    throw new Error(`Invalid config patch: ${result.error.message}`);
  }

  fs.mkdirSync(path.dirname(p.configPath), { recursive: true, mode: 0o700 });
  const tmp = `${p.configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(nextProject, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, p.configPath);
  return result.data;
}

/**
 * Config for the data directory that holds `dbPath` (`<dataDir>/codeplumb.db`), without resolving git paths.
 * For library code that only has a store (the duplicate engine reads thresholds on every call).
 */
export function loadConfigForDb(dbPath: string, env: NodeJS.ProcessEnv = process.env): CodePlumbConfig {
  const home = env.HOME || os.homedir();
  return loadConfig({
    configPath: path.join(path.dirname(dbPath), "config.json"),
    globalConfigPath: path.join(home, ".codeplumb", "config.json"),
  } as CodePlumbPaths);
}
