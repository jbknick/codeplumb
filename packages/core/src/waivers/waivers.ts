import { cleanUntrustedText } from "../text/untrusted.js";
import { WAIVER_MAX_DAYS, WAIVER_REASON_MAX, type Waiver, WaiversSchema } from "./schema.js";

const DAY_MS = 86_400_000;

/** The UTC calendar day of a date, as `YYYY-MM-DD`. */
export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

/** Parses the text of `.codeplumb/waivers.json`. Undefined gives none; invalid gives none and an `error`. Never throws. */
export function parseWaivers(text: string | undefined): { waivers: Waiver[]; error?: string } {
  if (text === undefined) return { waivers: [] };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { waivers: [], error: `waivers.json is invalid: ${e instanceof Error ? e.message : String(e)}` };
  }
  const r = WaiversSchema.safeParse(json);
  if (!r.success) {
    const i = r.error.issues[0];
    const where = i && i.path.length > 0 ? `${i.path.join(".")}: ` : "";
    return { waivers: [], error: `waivers.json is invalid: ${where}${i?.message ?? "unknown"}` };
  }
  return { waivers: r.data.waivers };
}

/**
 * The waivers that count today (UTC days). A waiver counts through its `expires` day; one whose `expires` is more than
 * `WAIVER_MAX_DAYS` days after `now` is ignored, so a hand-edited far date has no effect.
 */
export function activeWaivers(
  list: Waiver[],
  now: Date,
): { active: Waiver[]; ignored: { key: string; why: "expired" | "expires more than 90 days ahead" }[] } {
  const today = Date.parse(`${utcDay(now)}T00:00:00Z`);
  const active: Waiver[] = [];
  const ignored: { key: string; why: "expired" | "expires more than 90 days ahead" }[] = [];
  for (const w of list) {
    const days = Math.round((Date.parse(`${w.expires}T00:00:00Z`) - today) / DAY_MS);
    if (days < 0) ignored.push({ key: w.key, why: "expired" });
    else if (days > WAIVER_MAX_DAYS) ignored.push({ key: w.key, why: "expires more than 90 days ahead" });
    else active.push(w);
  }
  return { active, ignored };
}

/**
 * The active waiver for a finding: both the check and the key must match. `legacyKey` is the key the finding had
 * in v0.15.0, which keyed boundary findings on rule ids (built from the group ids); a waiver written then still counts.
 */
export function waiverFor(
  active: Waiver[],
  check: string,
  key: string,
  legacyKey?: string,
): Waiver | undefined {
  return active.find(
    (w) => w.check === check && (w.key === key || (legacyKey !== undefined && w.key === legacyKey)),
  );
}

/** Head entries with no identical entry (all four fields) on the base: a changed reason or a later expiry counts as added. */
export function addedWaivers(base: Waiver[], head: Waiver[]): Waiver[] {
  const same = (a: Waiver, b: Waiver): boolean =>
    a.key === b.key && a.check === b.check && a.reason === b.reason && a.expires === b.expires;
  return head.filter((h) => !base.some((b) => same(b, h)));
}

/** A reason as one plain code span: cleaned as untrusted text, every backtick an apostrophe. Use it wherever a reason is shown. */
export function formatReason(reason: string): string {
  return `\`${cleanUntrustedText(reason, WAIVER_REASON_MAX).replaceAll("`", "'")}\``;
}
