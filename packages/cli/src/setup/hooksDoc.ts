import { readIfExists } from "./files.js";

export const EVENTS = ["sessionstart", "posttooluse", "stop"] as const;
/** Event keys other than the three names above that mean the same hook (Copilot CLI's `agentStop`). */
const EVENT_ALIASES: Record<string, string> = { agentstop: "stop" };

export interface Entry {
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
    const command = typeof o.command === "string" ? o.command : o.bash;
    if (typeof command === "string" && event) out.push({ event, command });
    for (const [k, x] of Object.entries(o)) {
      const e = EVENT_ALIASES[normEvent(k)] ?? normEvent(k);
      walk(x, (EVENTS as readonly string[]).includes(e) ? e : event);
    }
  };
  walk(doc, undefined);
  return out;
}

export function readJson(file: string): unknown {
  try {
    return JSON.parse(readIfExists(file) ?? "");
  } catch {
    return undefined;
  }
}

/** A hook entry that runs CodePlumb. */
export const ours = (e: Entry): boolean => e.command.includes("codeplumb");
