/**
 * Whether a pull request is a bug fix, from what GitHub says about it. Pure: it imports nothing from `store/`,
 * `node:fs` or the network, and the Action imports it by this path, not from the core index.
 *
 * A pull request counts as a fix for one or more reasons, each a kind of evidence:
 * - `title`: the title starts like a conventional commit of type `fix`, such as `fix: ...`, `Fix(api): ...` or `fix!: ...`.
 * - `label`: the pull request has the label `bug`.
 * - `closes_bug`: an issue the pull request closes has the label `bug`.
 *
 * Leading whitespace in the title is ignored. Labels match whole, in any case. A title that only contains the word "fix" is not evidence. The titles and label
 * names are text written by other people: this function only compares them and returns fixed words.
 */
export type FixEvidence = "closes_bug" | "label" | "title";

export interface FixFacts {
  title: string;
  /** The names of the pull request's labels. */
  labels: string[];
  /** The issues the pull request closes, each with the names of its labels. */
  closes: { labels: string[] }[];
}

const TITLE = /^fix(\([^)]*\))?!?:/i;
const isBug = (label: string): boolean => label.toLowerCase() === "bug";

/** The kinds of evidence that the pull request is a fix, sorted and without duplicates. Empty: not a fix. */
export function fixEvidence(pr: FixFacts): FixEvidence[] {
  const kinds: FixEvidence[] = [];
  if (pr.closes.some((issue) => issue.labels.some(isBug))) kinds.push("closes_bug");
  if (pr.labels.some(isBug)) kinds.push("label");
  if (TITLE.test(pr.title.trimStart())) kinds.push("title");
  return kinds;
}
