/**
 * Spike #462, analysis only (the detector is not changed): for the labeled hits, would a narrower rule have kept the
 * real ones and dropped the false ones? Re-counts test cases and assertions with a changed pattern, on the base and
 * head text read through git from the clones that collect.ts made.
 *
 * Usage: pnpm tsx scripts/spikes/weakening-precision/rule-check.ts <work dir>
 *
 * Rules tried:
 *   tests-removed:      count `test.skipIf(...)(` and `test.runIf(...)(` as test cases (the product pattern misses them).
 *   assertions-removed: count `expect.poll(` as an assertion call (the product pattern misses it).
 *   type-escape:        treat a `.test-d.` file as a test file.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const work = process.argv[2];
if (work === undefined) throw new Error("usage: rule-check.ts <work dir>");
interface Hit {
  repo: string;
  pr: number;
  mergeCommit: string;
  path: string;
  line: number;
  kind: string;
  what: string;
}
interface Label {
  kind: string;
  order: number;
  repo: string;
  pr: number;
  path: string;
  label: string;
}
const hits = JSON.parse(readFileSync(join(here, "hits.json"), "utf8")) as Hit[];
const labels = JSON.parse(readFileSync(join(here, "labels.json"), "utf8")) as Label[];

const git = (repo: string, args: string[]): string | undefined => {
  try {
    return execFileSync("git", ["-C", join(work, `${repo}.git`), ...args], {
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
};

const TEST_CASE_RULE =
  /(?<![\w.$])(?:it|test)(?:\.(?:skip|todo|only|concurrent|fails|each|(?:skipIf|runIf)\([^()]*\)))*\(/g;
const ASSERTION_RULE = /(?<![\w.$])(?:expect(?:\.soft|\.poll)?|assert(?:\.\w{1,40})?)\(/g;
function count(text: string, re: RegExp): number {
  let n = 0;
  for (const l of text.split("\n")) {
    if (l.trimStart().startsWith("//")) continue;
    re.lastIndex = 0;
    for (const _ of l.matchAll(re)) n++;
  }
  return n;
}

/** The text inside `expect(` up to the first closing parenthesis: what the assertion is about. */
function subjects(text: string): Set<string> {
  const out = new Set<string>();
  for (const l of text.split("\n"))
    for (const m of l.matchAll(/expect\(([^)]*)\)/g)) out.add((m[1] ?? "").replace(/\s+/g, ""));
  return out;
}
/** Same-subject rule: a removed assertion counts only if no assertion on the same subject is left in the head. */
function lostSubject(base: string, head: string): boolean {
  const now = subjects(head);
  for (const s of subjects(base)) if (!now.has(s)) return true;
  return false;
}

const rows: { kind: string; label: string; stillFires: boolean; subjectFires: boolean }[] = [];
for (const kind of ["type-escape", "tests-removed", "assertions-removed"]) {
  const ofKind = hits.filter((h) => h.kind === kind).slice(0, 50);
  const lab = labels.filter((l) => l.kind === kind).sort((a, b) => a.order - b.order);
  ofKind.forEach((h, i) => {
    const l = lab[i];
    if (l === undefined || l.pr !== h.pr || l.path !== h.path)
      throw new Error(`labels and hits disagree at ${kind} ${i}`);
    let stillFires = true;
    let subjectFires = true;
    if (kind === "type-escape") stillFires = !/\.test-d\./.test(h.path);
    else {
      const base = git(h.repo, ["show", `${h.mergeCommit}^1:${h.path}`]);
      const head = git(h.repo, ["show", `${h.mergeCommit}:${h.path}`]);
      if (base !== undefined && head !== undefined) {
        const re = kind === "tests-removed" ? TEST_CASE_RULE : ASSERTION_RULE;
        // The product reports a hit when the base has more cases than the head (assertions only when cases did not drop).
        const cases = count(base, TEST_CASE_RULE) - count(head, TEST_CASE_RULE);
        if (kind === "tests-removed") stillFires = cases > 0;
        else {
          stillFires = cases <= 0 && count(base, re) - count(head, re) > 0;
          subjectFires = stillFires && lostSubject(base, head);
        }
      }
    }
    rows.push({ kind, label: l.label, stillFires, subjectFires });
  });
}
for (const kind of ["type-escape", "tests-removed", "assertions-removed"]) {
  const r = rows.filter((x) => x.kind === kind);
  const by = (label: string, fires: boolean) =>
    r.filter((x) => x.label === label && x.stillFires === fires).length;
  const bySubject = (label: string) => r.filter((x) => x.label === label && !x.subjectFires).length;
  console.log(
    `${kind}: false dropped ${by("false", false)} of ${r.filter((x) => x.label === "false").length}; real dropped ${by("real", false)} of ${r.filter((x) => x.label === "real").length}; unsure dropped ${by("unsure", false)} of ${r.filter((x) => x.label === "unsure").length}` +
      (kind === "assertions-removed"
        ? `; same-subject rule (also with poll): false dropped ${bySubject("false")}, real dropped ${bySubject("real")}, unsure dropped ${bySubject("unsure")}`
        : ""),
  );
}
