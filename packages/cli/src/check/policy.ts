import {
  baseReader,
  cleanUntrustedText,
  emptyRules,
  GATE_GIT_TIMEOUT_MS,
  type Rules,
  RulesSchema,
  rulesProblem,
} from "@codeplumb/core";

/** The files the gate reads as policy, always from one commit and never from the working tree. */
export const POLICY_FILES = [
  ".codeplumb/rules.json",
  ".codeplumb/waivers.json",
  ".codeplumb/baseline.json",
  ".codeplumb/ignore.json",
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
 * file gives empty rules; an invalid one gives empty rules and `rulesError`. Never reads the working tree.
 */
export function loadPolicy(root: string, ref: string): Policy {
  const reader = baseReader(root, ref, GATE_GIT_TIMEOUT_MS);
  const at = reader.ref ?? ref;
  reader.prefetch(POLICY_FILES);
  const ref12 = at.slice(0, 12);
  // A policy file git cannot hand over for its size is not a missing one: the run fails.
  const read = (rel: string): string | undefined => {
    const found = reader.read(rel);
    if (found === undefined && reader.tooLarge(rel))
      throw new Error(`${rel} at ${ref12} is too large to read`);
    return found;
  };
  const text = read(RULES_PATH);
  let rules = emptyRules();
  let rulesError: string | undefined;
  if (text !== undefined) {
    const problem = firstProblem(text);
    if (problem === undefined) rules = RulesSchema.parse(JSON.parse(text));
    else
      rulesError = `rules.json at ${ref12} is invalid: ${cleanUntrustedText(problem, 200).replace(/\s+/g, " ")}; nothing blocks`;
  }
  return {
    ref: at,
    rules,
    rulesFound: text !== undefined,
    ...(rulesError === undefined ? {} : { rulesError }),
    read,
  };
}
