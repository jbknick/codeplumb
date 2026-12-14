import fs from "node:fs";
import path from "node:path";
import {
  baseReader,
  cleanUntrustedText,
  emptyRules,
  type Rules,
  RulesSchema,
  rulesProblem,
} from "@codeplumb/core";

/** The files the gate reads as policy from one commit. Only rules.json may come from the working tree (see `loadPolicy`). */
export const POLICY_FILES = [
  ".codeplumb/rules.json",
  ".codeplumb/waivers.json",
  ".codeplumb/baseline.json",
  ".github/CODEOWNERS",
  "CODEOWNERS",
  "docs/CODEOWNERS",
] as const;

const RULES_PATH = POLICY_FILES[0];

export interface Policy {
  /** The commit the policy was read from. */
  ref: string;
  /** The rules at `ref`; empty rules (every check `warn`) when the file is missing or invalid. */
  rules: Rules;
  /** Set when rules.json at `ref` is invalid: the one-line reason, which says nothing blocks. */
  rulesError?: string;
  /** False when there is no rules.json at `ref`: the gate is advisory. An invalid file counts as found. */
  rulesFound: boolean;
  /** Where the rules came from: the saved file in the working tree, or the file at `ref`. */
  rulesSource: "working-tree" | "commit";
  /** The text of the rules that were used, or undefined when there is none. */
  rulesText: string | undefined;
  /** The text of a policy file at `ref`, or undefined when it is not there. */
  read(rel: string): string | undefined;
}

/** The first problem of an invalid rules file, as one short line. */
export function firstProblem(text: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return "cannot parse JSON";
  }
  return rulesProblem(json);
}

/**
 * Reads the policy files at `ref` (a commit, taken exactly) with one `git cat-file --batch` call. A missing rules
 * file gives empty rules; an invalid one gives empty rules and `rulesError`. Waivers, baseline and CODEOWNERS are
 * never read from the working tree. With `workingTree` set, rules.json is read from the saved file in the working
 * tree when there is one (so a hand edit counts before it is committed) and from `ref` otherwise. The Action and
 * `--policy-from` leave it off: there the rules are exactly the commit's, so a pull request cannot weaken its own gate.
 */
export function loadPolicy(root: string, ref: string, opts: { workingTree?: boolean } = {}): Policy {
  const reader = baseReader(root, ref);
  const at = reader.ref ?? ref;
  reader.prefetch(POLICY_FILES);
  const ref12 = at.slice(0, 12);
  let text = reader.read(RULES_PATH);
  let rulesSource: Policy["rulesSource"] = "commit";
  if (opts.workingTree === true) {
    try {
      text = fs.readFileSync(path.join(root, RULES_PATH), "utf8");
      rulesSource = "working-tree";
    } catch {
      // not saved in the working tree: the committed file stands
    }
  }
  const where =
    rulesSource === "working-tree" ? "rules.json (saved, not committed)" : `rules.json at ${ref12}`;
  let rules = emptyRules();
  let rulesError: string | undefined;
  if (text !== undefined) {
    const problem = firstProblem(text);
    if (problem === undefined) rules = RulesSchema.parse(JSON.parse(text));
    else
      rulesError = `${where} is invalid: ${cleanUntrustedText(problem, 200).replace(/\s+/g, " ")}; nothing blocks`;
  }
  return {
    ref: at,
    rules,
    rulesFound: text !== undefined,
    rulesSource,
    rulesText: text,
    ...(rulesError === undefined ? {} : { rulesError }),
    read: (rel) => reader.read(rel),
  };
}
