import {
  CodePlumbConfigSchema,
  ensureDataDir,
  loadConfig,
  resolvePaths,
  saveProjectConfig,
} from "@codeplumb/core";
import type { Command } from "commander";
import { EXIT_OK, fail, writeStdout } from "./shared.js";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Keys below these paths are free-form records, so unknown names are allowed there. */
const OPEN_RECORDS = new Set(["workspaces.overrides"]);
/** Read-only keys synthesized by `loadConfig` from other files; never written to config.json. */
const READONLY_KEYS = new Set(["ignored"]);

function unwrapSchema(schema: unknown): unknown {
  let cur = schema as { def?: { type?: string; innerType?: unknown } } | undefined;
  while (
    cur?.def &&
    (cur.def.type === "optional" || cur.def.type === "default" || cur.def.type === "nullable")
  ) {
    cur = cur.def.innerType as typeof cur;
  }
  return cur;
}

/** Walks `CodePlumbConfigSchema` so optional blocks (`precise.*`, `team.*`, `check.base`) are accepted without hardcoding. */
function isKnownConfigKey(parts: string[]): boolean {
  let cur: unknown = unwrapSchema(CodePlumbConfigSchema);
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i] as string;
    const prefix = parts.slice(0, i).join(".");
    if (OPEN_RECORDS.has(prefix)) return true;
    const obj = cur as { def?: { type?: string; shape?: Record<string, unknown> } } | undefined;
    if (obj?.def?.type !== "object" || !obj.def.shape || !(seg in obj.def.shape)) return false;
    cur = unwrapSchema(obj.def.shape[seg]);
  }
  return true;
}

function lookup(cfg: unknown, parts: string[]): { found: boolean; value?: unknown } {
  let cur: unknown = cfg;
  for (const p of parts) {
    if (!isObj(cur) || !(p in cur)) return { found: false };
    cur = cur[p];
  }
  return { found: true, value: cur };
}

function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw; // a bare word such as `timeboxed` is a string
  }
}

/** Turns the schema error carried by saveProjectConfig into one readable line. */
function describe(key: string, err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  const start = msg.indexOf("[");
  try {
    const issues = JSON.parse(start >= 0 ? msg.slice(start) : msg) as {
      path?: unknown[];
      message?: string;
    }[];
    const first = issues[0];
    if (first) {
      return new Error(
        `Invalid value for ${(first.path ?? []).join(".") || key}: ${first.message ?? "does not match the config schema"}`,
      );
    }
  } catch {
    // not JSON; fall through
  }
  return new Error(`Invalid value for ${key}: ${msg}`);
}

export function registerConfig(program: Command): void {
  const config = program.command("config").description("Read or write project config (dot.keys)");

  config
    .command("get")
    .description("Print the effective value of a config key (the whole config when no key is given)")
    .argument("[key]", "dot.separated key, e.g. duplicates.mode")
    .action((key: string | undefined) => {
      try {
        const paths = resolvePaths(process.cwd());
        const cfg = loadConfig(paths);
        let value: unknown = cfg;
        if (key) {
          const r = lookup(cfg, key.split("."));
          if (!r.found) throw new Error(`Unknown config key: ${key}`);
          value = r.value;
        }
        writeStdout(typeof value === "string" ? `${value}\n` : `${JSON.stringify(value, null, 2)}\n`);
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });

  config
    .command("set")
    .description("Set a project config key to a JSON value (or a plain string)")
    .argument("<key>", "dot.separated key, e.g. duplicates.mode")
    .argument("<value>", "JSON, or a bare string")
    .action((key: string, raw: string) => {
      try {
        const paths = resolvePaths(process.cwd());
        const parts = key.split(".");
        if (parts.some((p) => p === "")) throw new Error(`Invalid config key: ${key}`);
        if (READONLY_KEYS.has(parts[0] as string)) {
          throw new Error(
            `${parts[0]} is read-only; edit .codeplumb/ignore.json or run codeplumb ignores add`,
          );
        }
        const leaf = parts[parts.length - 1] as string;
        const parentParts = parts.slice(0, -1);
        if (!isKnownConfigKey(parts)) throw new Error(`Unknown config key: ${key}`);

        const patch: Obj = {};
        let cur = patch;
        for (const p of parentParts) {
          const next: Obj = {};
          cur[p] = next;
          cur = next;
        }
        cur[leaf] = parseValue(raw);
        ensureDataDir(paths);
        try {
          saveProjectConfig(paths, patch);
        } catch (err) {
          throw describe(key, err);
        }
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
