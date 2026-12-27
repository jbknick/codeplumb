import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatchEntry,
  isAccepted,
  type JudgmentRule,
  loadRules,
  prepareReview,
  readCatches,
  readReview,
  repoCounts,
  resolvePaths,
} from "@codeplumb/core";
import { afterEach, describe, expect, it } from "vitest";
import { type Connected, call, connect, makeRepo, type Repo } from "./testkit.js";

const repos: Repo[] = [];
const conns: Connected[] = [];
afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
  for (const r of repos.splice(0)) r.cleanup();
});

const RULE = { id: "no-magic", files: ["src/math.ts"], text: "Name every constant." };
const EDIT = "export function clampTo(value: number): number {\n  return Math.min(value, 4242);\n}\n";

async function setup() {
  const repo = makeRepo({ ".env": "SECRET=1\n" });
  repos.push(repo);
  repo.write(".codeplumb/rules.json", JSON.stringify({ version: 1, judgment: [RULE] }));
  repo.write("src/math.ts", `${repo.git("show", "HEAD:src/math.ts")}${EDIT}`);
  repo.write(".env", "SECRET=changed-value\n");
  const conn = await connect(repo);
  conns.push(conn);
  const rules = loadRules(repo.dir).rules.judgment as JudgmentRule[];
  const rec = prepareReview(repo.paths, rules, ["src/math.ts", ".env"], { session: "abcd" });
  if (!rec) throw new Error("no review");
  return { repo, client: conn.client, rec };
}

describe("review tools", () => {
  it("claim returns the diff and rules, never a sensitive file, in a 0600 file", async () => {
    const { repo, client, rec } = await setup();
    const r = await call(client, "codeplumb_review_claim", { review_id: rec.id });
    const j = r.json as { untrusted_diff: string; rules: { id: string; untrusted_text: string }[] };
    expect(j.untrusted_diff).toContain("+  return Math.min(value, 4242);");
    expect(j.untrusted_diff).not.toContain("SECRET");
    expect(j.untrusted_diff).not.toContain(".env");
    expect(j.rules).toEqual([{ id: "no-magic", untrusted_text: "Name every constant." }]);
    expect(statSync(join(repo.paths.dataDir, "reviews", `${rec.id}.json`)).mode & 0o777).toBe(0o600);
  });

  it.each(["", "ABCDEF0123456789", "0123456789abcde", "../../etc/passwd", "0123456789abcdef0"])(
    "a bad review_id %j is invalid_input",
    async (bad) => {
      const { client } = await setup();
      for (const name of ["codeplumb_review_claim", "codeplumb_review_submit", "codeplumb_review_dispute"]) {
        const r = await call(client, name, {
          review_id: bad,
          findings: [],
          rule_id: "x",
          path: "p",
          reason: "r",
        });
        expect(r.isError).toBe(true);
        expect(r.json).toMatchObject({ error: "invalid_input" });
      }
    },
  );

  it("an unknown id answers unknown_review", async () => {
    const { client } = await setup();
    const r = await call(client, "codeplumb_review_claim", { review_id: "0123456789abcdef" });
    expect(r.json).toMatchObject({ error: "unknown_review" });
  });

  it("submit rejects an unknown rule, a path outside the diff and evidence not in the diff", async () => {
    const { repo, client, rec } = await setup();
    const good = {
      rule_id: "no-magic",
      path: "src/math.ts",
      line: 2,
      evidence: "Math.min(value, 4242)",
      fix: "Name it.",
    };
    for (const bad of [
      { ...good, rule_id: "other" },
      { ...good, path: ".env" },
      { ...good, evidence: "Math.min(value, 9999)" },
      { ...good, evidence: "x".repeat(301) },
      { ...good, line: 0 },
    ]) {
      const r = await call(client, "codeplumb_review_submit", { review_id: rec.id, findings: [bad] });
      expect(r.json).toMatchObject({ rejected: true });
      expect((r.json.reasons as string[]).length).toBeGreaterThan(0);
    }
    expect(readReview(repo.paths, rec.id)?.status).toBe("pending");
  });

  it("an empty submit accepts the hash", async () => {
    const { repo, client, rec } = await setup();
    const r = await call(client, "codeplumb_review_submit", { review_id: rec.id, findings: [] });
    expect(r.json).toMatchObject({ status: "accepted", findings: [] });
    expect(isAccepted(repo.paths, rec.hash)).toBe(true);
  });

  it("a submit on a review that has findings changes nothing, an empty list included", async () => {
    const { repo, client, rec } = await setup();
    const finding = {
      rule_id: "no-magic",
      path: "src/math.ts",
      line: 2,
      evidence: "Math.min(value, 4242)",
      fix: "Name it.",
    };
    await call(client, "codeplumb_review_submit", { review_id: rec.id, findings: [finding] });
    for (const findings of [[], [{ ...finding, fix: "Other." }]]) {
      const r = await call(client, "codeplumb_review_submit", { review_id: rec.id, findings });
      expect(r.json).toMatchObject({
        status: "findings",
        already_has_findings: true,
        findings: [{ untrusted_fix: "Name it." }],
      });
      expect(isAccepted(repo.paths, rec.hash)).toBe(false);
      expect(readReview(repo.paths, rec.id)?.findings).toHaveLength(1);
      expect(readReview(repo.paths, rec.id)?.findings?.[0]?.fix).toBe("Name it.");
    }
  });

  it("claim fits the limit with every rule when the diff is full of quotes and backslashes", async () => {
    const repo = makeRepo({});
    repos.push(repo);
    const rules = Array.from({ length: 8 }, (_, i) => ({
      id: `rule-${i}`,
      files: ["src/**"],
      text: `Quote "${i}" \\ `.repeat(40).slice(0, 400),
    }));
    repo.write(".codeplumb/rules.json", JSON.stringify({ version: 1, judgment: rules }));
    const line = `const s = "\\"\\"\\\\";`;
    for (let f = 0; f < 6; f++) repo.write(`src/f${f}.ts`, `${line}\n`.repeat(160));
    const conn = await connect(repo);
    conns.push(conn);
    const list = loadRules(repo.dir).rules.judgment as JudgmentRule[];
    const rec = prepareReview(
      repo.paths,
      list,
      [0, 1, 2, 3, 4, 5].map((f) => `src/f${f}.ts`),
    );
    if (!rec) throw new Error("no review");
    const r = await call(conn.client, "codeplumb_review_claim", { review_id: rec.id });
    const j = r.json as {
      untrusted_diff: string;
      rules: unknown[];
      untrusted_notes: string[];
      truncated?: boolean;
    };
    expect(j.truncated).toBeUndefined();
    expect(j.rules).toHaveLength(8);
    expect(JSON.stringify(j).length).toBeLessThanOrEqual(24_000);
    expect(j.untrusted_diff.length).toBeGreaterThan(1000);
    expect(j.untrusted_notes.join(" ")).toContain("left out to fit the answer");
  });

  it("findings are stored and logged, a dispute resolves them and is logged, and then the hash is accepted", async () => {
    const { repo, client, rec } = await setup();
    const finding = {
      rule_id: "no-magic",
      path: "src/math.ts",
      line: 2,
      evidence: "Math.min(value, 4242)",
      fix: "Name it.",
    };
    const s = await call(client, "codeplumb_review_submit", { review_id: rec.id, findings: [finding] });
    expect(s.json).toMatchObject({
      status: "findings",
      findings: [
        { rule_id: "no-magic", untrusted_evidence: "Math.min(value, 4242)", untrusted_fix: "Name it." },
      ],
    });
    expect(isAccepted(repo.paths, rec.hash)).toBe(false);
    const wrong = await call(client, "codeplumb_review_dispute", {
      review_id: rec.id,
      rule_id: "nope",
      path: "src/math.ts",
      reason: "it is fine",
    });
    expect(wrong.json).toMatchObject({ error: "no_such_finding" });
    const d = await call(client, "codeplumb_review_dispute", {
      review_id: rec.id,
      rule_id: "no-magic",
      path: "src/math.ts",
      reason: "4242 is the documented limit",
    });
    expect(d.json).toMatchObject({ status: "accepted", open: 0 });
    expect(isAccepted(repo.paths, rec.hash)).toBe(true);
    const log: CatchEntry[] = readCatches(repo.paths.logsDir);
    expect(log.map((e) => [e.check, e.event, e.rule])).toEqual([
      ["judgment", "caught", "no-magic"],
      ["judgment", "disputed", "no-magic"],
    ]);
  });
});

describe("review catches in a workspace", () => {
  it("name their repo, so that repo's counts hold them", async () => {
    const helperPath = "../../core/test/helpers/fixture.js";
    const { materializeMultirepo } = (await import(/* @vite-ignore */ helperPath)) as {
      materializeMultirepo: () => Promise<{ repos: { api: string }; cleanup(): Promise<void> }>;
    };
    const mr = await materializeMultirepo();
    const data = mkdtempSync(join(tmpdir(), "codeplumb-review-workspace-"));
    try {
      const dir = mr.repos.api;
      const env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
      mkdirSync(join(dir, ".codeplumb"), { recursive: true });
      writeFileSync(join(dir, ".codeplumb/rules.json"), JSON.stringify({ version: 1, judgment: [RULE] }));
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/math.ts"), EDIT);
      const paths = resolvePaths(dir, env);
      const rules = loadRules(dir).rules.judgment as JudgmentRule[];
      const rec = prepareReview(paths, rules, ["src/math.ts"], { session: "abcd" });
      if (!rec) throw new Error("no review");
      const conn = await connect({ dir, env } as unknown as Repo);
      conns.push(conn);
      const finding = {
        rule_id: "no-magic",
        path: "src/math.ts",
        line: 2,
        evidence: "Math.min(value, 4242)",
        fix: "Name it.",
      };
      await call(conn.client, "codeplumb_review_submit", { review_id: rec.id, findings: [finding] });
      const { total } = repoCounts({
        paths,
        team: {},
        month: new Date().toISOString().slice(0, 7),
        install: "0".repeat(16),
        entries: readCatches(paths.logsDir),
      });
      expect(total.rows).toContainEqual({ check: "other", group: null, event: "caught", count: 1 });
      await call(conn.client, "codeplumb_review_dispute", {
        review_id: rec.id,
        rule_id: "no-magic",
        path: "src/math.ts",
        reason: "A test value.",
      });
      expect(readCatches(paths.logsDir).map((e) => [e.event, e.repo])).toEqual([
        ["caught", paths.repo],
        ["disputed", paths.repo],
      ]);
    } finally {
      rmSync(data, { recursive: true, force: true });
      await mr.cleanup();
    }
  });
});
