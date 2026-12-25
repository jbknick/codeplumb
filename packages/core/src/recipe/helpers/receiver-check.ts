import type { CompletedBudget, RegexMatch, RegexResult, RegexRunner } from "./bounded-regex.js";
import { escapeRe } from "./receiver-decl.js";

/**
 * The receiver check of a `request`, `read` or `write` rule: the rule's `receiverDecl` patterns (the recipe's own
 * regexes) read the text of the declaration of the call's receiver. The verdict depends on the pattern with the member
 * name put in, and on that text, and on nothing else, so it is kept per (pattern, text) for the run: a declaration costs
 * one regex job however many calls use it. The jobs of this check that complete are charged to one `CompletedBudget` for
 * the whole index run (shared by its callers), not to a runner's run budget; only a job that times out is charged to
 * that. So what a run reads does not depend on how busy the machine is, and the time is bounded.
 */

/** The most (pattern, text) pairs kept; past it the cache starts over, so memory stays bounded on a huge repository. */
const MAX_VERDICTS = 20_000;

export type ReceiverVerdict =
  | { status: "hit"; group: string | undefined }
  | { status: "none" }
  | { status: "failed"; result: Extract<RegexResult, { ok: false }> };

export class ReceiverCheck {
  private verdicts = new Map<string, Map<string, RegexMatch | null>>();
  private count = 0;

  /** `runner` is called when a job has to run, so the caller creates its runner only when a rule needs one. */
  constructor(
    private readonly runner: () => RegexRunner,
    private readonly budget: CompletedBudget,
  ) {}

  /**
   * The first pattern, in order, that matches `decl.text` and that `accept` takes (its first group, which is the
   * caller's to read), or `none`; a pattern that times out or does not compile fails the check.
   */
  check(
    patterns: readonly string[],
    decl: { text: string; prop: string },
    accept: (group: string | undefined) => boolean = () => true,
  ): ReceiverVerdict {
    for (const tpl of patterns) {
      const source = tpl.replaceAll("{prop}", escapeRe(decl.prop));
      let byText = this.verdicts.get(source);
      let hit = byText?.get(decl.text);
      if (hit === undefined) {
        const r = this.runner().run(source, "s", decl.text, true, { completed: this.budget });
        if (!r.ok) return { status: "failed", result: r };
        hit = r.matches[0] ?? null;
        if (++this.count > MAX_VERDICTS) {
          this.verdicts = new Map();
          this.count = 1;
          byText = undefined;
        }
        if (!byText) {
          byText = new Map();
          this.verdicts.set(source, byText);
        }
        byText.set(decl.text, hit);
      }
      if (hit && accept(hit.groups[1])) return { status: "hit", group: hit.groups[1] };
    }
    return { status: "none" };
  }
}

/**
 * The rejected calls per rule id (the key of each is `rule\0file\0position`). A rule skipped for a regex that failed
 * has none: its receiver check did not finish, so the gate reads it as it always did.
 */
export function rejectedCounts(
  keys: ReadonlySet<string>,
  skipped: ReadonlySet<string>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of keys) {
    const rule = k.slice(0, k.indexOf("\0"));
    if (!skipped.has(rule)) out[rule] = (out[rule] ?? 0) + 1;
  }
  return out;
}
