import type { CatchEntry } from "../catchlog/log.js";

export interface RuleStats {
  rule: string;
  /** `caught` events. */
  fired: number;
  /** `fixed` events. */
  fixed: number;
  /** Caught keys whose last event is `stale`, or that were never fixed: left in place. */
  overridden: number;
  /** `disputed` events. */
  disputed: number;
}

/**
 * Per rule id, from the catch log: how often it fired, was fixed, was left in place and was disputed. Rules in `ids`
 * with no events are listed with zeros; a rule id only the log knows (a removed rule) is listed too. Pure.
 */
export function ruleStats(entries: readonly CatchEntry[], ids: readonly string[] = []): RuleStats[] {
  const by = new Map<string, RuleStats>();
  const get = (rule: string): RuleStats => {
    let s = by.get(rule);
    if (s === undefined) {
      s = { rule, fired: 0, fixed: 0, overridden: 0, disputed: 0 };
      by.set(rule, s);
    }
    return s;
  };
  for (const id of ids) get(id);
  // The last lifecycle event of each key of a session: fixed closes it, caught and stale leave it in place.
  const last = new Map<string, { rule: string; event: string }>();
  for (const e of entries) {
    if (e.rule === undefined) continue;
    const s = get(e.rule);
    if (e.event === "disputed") s.disputed++;
    else {
      if (e.event === "caught") s.fired++;
      else if (e.event === "fixed") s.fixed++;
      last.set(`${e.session}\0${e.key}`, { rule: e.rule, event: e.event });
    }
  }
  for (const { rule, event } of last.values()) if (event !== "fixed") get(rule).overridden++;
  return [...by.values()].sort((a, b) => (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
}
