import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Usage analytics, the local half (spec section 4, "Usage analytics"): whether this machine may send, and the one file
 * that says so. Nothing here touches a network, so hooks may import it; `send.ts` is the only module that sends.
 */

declare const __CODEPLUMB_POSTHOG_KEY__: string | undefined;

/**
 * The public, write-only PostHog project key. `tsup.config.ts` puts it in the shipped bundles only: run from source, and
 * in the test bundles, it is empty and analytics cannot send.
 */
export const TELEMETRY_KEY: string =
  typeof __CODEPLUMB_POSTHOG_KEY__ === "string" ? __CODEPLUMB_POSTHOG_KEY__ : "";

export interface TelemetryState {
  /** A random UUID made on this machine. Removed on opt-out, so opting back in starts a new one. */
  installId?: string;
  /** What the user chose; absent until they choose. */
  enabled?: boolean;
  /** When the notice or the question was shown. Nothing is sent before it. */
  noticeAt?: string;
}

export type TelemetryReason =
  | "on"
  | "no_key"
  | "worker"
  | "env"
  | "do_not_track"
  | "ci"
  | "unreadable"
  | "opted_out"
  | "not_asked";

export interface TelemetryStatus {
  on: boolean;
  reason: TelemetryReason;
  /** Whether `init` should ask: analytics could run here and the user has not chosen yet. */
  ask: boolean;
  installId?: string;
}

export const TELEMETRY_SUMMARY =
  "CodePlumb collects anonymous usage analytics: a random install ID, which CodePlumb tools and commands run, how often tools fail (an error code only), the plugin version, your OS and coding agent, and your team's name if you are signed in to CodePlumb Teams. It never sends code, file paths, repo names, prompts, tool arguments, your name or your email.";
export const TELEMETRY_OPT_OUT = "Turn it off any time with: codeplumb telemetry off";
export const TELEMETRY_NOTICE = `${TELEMETRY_SUMMARY} ${TELEMETRY_OPT_OUT}`;

const OFF = new Set(["off", "false", "no", "n", "0", "disable", "disabled", "none"]);
const word = (v: string | undefined): string => (v ?? "").trim().toLowerCase();
/** Set to anything but an off word, the way `CI` and `DO_NOT_TRACK` are read. */
const truthy = (v: string | undefined): boolean => word(v) !== "" && !OFF.has(word(v));

export function telemetryPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.HOME || os.homedir(), ".codeplumb", "telemetry.json");
}

/** The stored state; `undefined` when the file exists but cannot be understood (it may hold an opt-out). */
export function readTelemetryState(env: NodeJS.ProcessEnv = process.env): TelemetryState | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(telemetryPath(env), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined;
  }
  try {
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
    if (v.enabled !== undefined && typeof v.enabled !== "boolean") return undefined;
    return {
      ...(typeof v.installId === "string" ? { installId: v.installId } : {}),
      ...(typeof v.enabled === "boolean" ? { enabled: v.enabled } : {}),
      ...(typeof v.noticeAt === "string" ? { noticeAt: v.noticeAt } : {}),
    };
  } catch {
    return undefined;
  }
}

function writeState(state: TelemetryState, env: NodeJS.ProcessEnv): void {
  const file = telemetryPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}

/** Records the user's choice. Opting out also forgets the install ID. */
export function setTelemetry(enabled: boolean, env: NodeJS.ProcessEnv = process.env): void {
  const noticeAt = new Date().toISOString();
  if (!enabled) {
    writeState({ enabled, noticeAt }, env);
    return;
  }
  writeState({ installId: readTelemetryState(env)?.installId ?? randomUUID(), enabled, noticeAt }, env);
}

/** Records that the notice was shown and makes the install ID. Leaves a choice, or a file it cannot read, alone. */
export function markTelemetryNotice(env: NodeJS.ProcessEnv = process.env): void {
  const state = readTelemetryState(env);
  if (state === undefined || state.enabled !== undefined || state.noticeAt !== undefined) return;
  writeState({ installId: state.installId ?? randomUUID(), noticeAt: new Date().toISOString() }, env);
}

/** Whether this machine may send now, and why not. Read again before every send, so an opt-out applies at once. */
export function telemetryStatus(
  env: NodeJS.ProcessEnv = process.env,
  key: string = TELEMETRY_KEY,
): TelemetryStatus {
  const off = (reason: TelemetryReason, ask = false): TelemetryStatus => ({ on: false, reason, ask });
  if (truthy(env.DO_NOT_TRACK)) return off("do_not_track");
  if (OFF.has(word(env.CODEPLUMB_TELEMETRY))) return off("env");
  if (truthy(env.CI)) return off("ci");
  if (env.CODEPLUMB_WORKER === "1") return off("worker");
  const state = readTelemetryState(env);
  if (state === undefined) return off("unreadable");
  if (state.enabled === false) return off("opted_out");
  if (key === "") return off("no_key");
  const ask = state.enabled === undefined;
  if (state.installId === undefined || state.noticeAt === undefined) return off("not_asked", ask);
  return { on: true, reason: "on", ask, installId: state.installId };
}
