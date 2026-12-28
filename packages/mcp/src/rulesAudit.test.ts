import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Connected, call, connect, indexAndSync, makeRepo, type Repo } from "./testkit.js";

const repos: Repo[] = [];
const conns: Connected[] = [];
afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
  for (const r of repos.splice(0)) r.cleanup();
});

async function setup(files: Record<string, string>) {
  const repo = makeRepo(files);
  repos.push(repo);
  await indexAndSync(repo);
  const conn = await connect(repo);
  conns.push(conn);
  return { repo, client: conn.client };
}

const GROUPS = {
  version: 1,
  groups: [{ id: "ui", name: "UI", selectors: [{ type: "glob", glob: "src/**" }], mayUse: [] }],
  checks: { cycles: "off", duplicates: "warn", suppressions: "warn", forbid: "warn" },
};

describe("rules audit tools", () => {
  it("pages 100 candidates under 4,000 characters and lists stale references", async () => {
    const lines = Array.from(
      { length: 100 },
      (_, i) => `- Rule number ${i} says to keep module ${i} tidy and small.`,
    );
    const { client } = await setup({ "CLAUDE.md": `# R\n\n${lines.join("\n")}\n- See \`docs/GONE.md\`.\n` });
    const top = await call(client, "codeplumb_rules_audit_status", {});
    expect(top.text.length).toBeLessThan(4000);
    expect(top.json).toMatchObject({ files: [{ path: "CLAUDE.md", rules: 101, stale: 1 }] });
    const seen: string[] = [];
    let offset = 0;
    let staleRefs = 0;
    for (let guard = 0; guard < 50; guard++) {
      const page = await call(client, "codeplumb_rules_audit_status", {
        file: "CLAUDE.md",
        offset,
        limit: 50,
      });
      expect(page.text.length).toBeLessThan(4000);
      const j = page.json as {
        untrusted_rules: { id: string }[];
        stale: unknown[];
        next_offset?: number;
        truncated?: boolean;
      };
      expect(j.truncated).toBeUndefined();
      seen.push(...j.untrusted_rules.map((r) => r.id));
      staleRefs += j.stale.length;
      if (j.next_offset === undefined) break;
      offset = j.next_offset;
    }
    expect(new Set(seen).size).toBe(101);
    expect(staleRefs).toBe(1);
  });

  it("previews without writing, rejects an unknown id, and applies keeping groups and checks", async () => {
    const { repo, client } = await setup({
      "CLAUDE.md": "- Never use console.log in src.\n- Keep functions small.\n",
    });
    repo.write(".codeplumb/rules.json", JSON.stringify(GROUPS));
    repo.write("src/noisy.ts", "export const a = 1;\nconsole.log(a);\n");
    repo.git("add", "-A");
    repo.commit("noisy");
    const page = (await call(client, "codeplumb_rules_audit_status", { file: "CLAUDE.md" })).json as {
      untrusted_rules: { id: string; untrusted_text: string }[];
    };
    const [logRule, smallRule] = page.untrusted_rules;
    const before = readFileSync(join(repo.dir, ".codeplumb/rules.json"), "utf8");
    const proposals = [
      {
        rule_id: logRule?.id,
        class: "forbid",
        forbid: {
          id: "no-console",
          files: ["src/**/*.ts"],
          regex: "console\\.log\\(",
          message: "Use the logger",
        },
      },
      {
        rule_id: smallRule?.id,
        class: "judgment",
        judgment: { id: "small-fns", files: ["src/**"], text: "Keep functions small." },
      },
      { rule_id: "deadbeef0000", class: "keep" },
    ];
    const preview = (await call(client, "codeplumb_rules_audit_submit", { proposals })).json as {
      applied: boolean;
      backtests: { rule_id: string; commitsWithHits: number; hits_total: number; samples: string[] }[];
      rejected: { index: number; reason: string }[];
    };
    expect(preview.applied).toBe(false);
    expect(preview.backtests[0]).toMatchObject({ rule_id: logRule?.id, commitsWithHits: 1, hits_total: 1 });
    expect(preview.backtests[0]?.samples.length).toBeLessThanOrEqual(5);
    expect(preview.rejected).toEqual([
      { index: 2, rule_id: "deadbeef0000", reason: expect.stringContaining("unknown") },
    ]);
    expect(readFileSync(join(repo.dir, ".codeplumb/rules.json"), "utf8")).toBe(before);

    const applied = (await call(client, "codeplumb_rules_audit_submit", { proposals, apply: true })).json as {
      ok: boolean;
      written: { forbid: string[]; judgment: string[] };
    };
    expect(applied).toMatchObject({ ok: true, written: { forbid: ["no-console"], judgment: ["small-fns"] } });
    const written = JSON.parse(readFileSync(join(repo.dir, ".codeplumb/rules.json"), "utf8"));
    expect(written.groups).toHaveLength(1);
    expect(written.checks.cycles).toBe("off");
    expect(written.forbid[0]).toMatchObject({ id: "no-console", source: "CLAUDE.md:1" });
    expect(written.judgment[0]).toMatchObject({ id: "small-fns", source: "CLAUDE.md:2" });

    const after = (await call(client, "codeplumb_rules_audit_status", {})).json as {
      current: { forbid: string[]; judgment: string[] };
    };
    expect(after.current).toMatchObject({ forbid: ["no-console"], judgment: ["small-fns"] });
  });

  it("answers ok:false and writes nothing when rules.json is invalid", async () => {
    const { repo, client } = await setup({ "CLAUDE.md": "- Never use console.log in src.\n" });
    repo.write(".codeplumb/rules.json", "{ nope");
    const page = (await call(client, "codeplumb_rules_audit_status", { file: "CLAUDE.md" })).json as {
      untrusted_rules: { id: string }[];
    };
    const r = (
      await call(client, "codeplumb_rules_audit_submit", {
        apply: true,
        proposals: [
          {
            rule_id: page.untrusted_rules[0]?.id,
            class: "judgment",
            judgment: { id: "j", files: ["src/**"], text: "x" },
          },
        ],
      })
    ).json as { ok: boolean };
    expect(r.ok).toBe(false);
    expect(readFileSync(join(repo.dir, ".codeplumb/rules.json"), "utf8")).toBe("{ nope");
  });

  it("rejects an id that a lint rule already has and keeps the lint rules", async () => {
    const { repo, client } = await setup({ "CLAUDE.md": "- Never use console.log in src.\n" });
    const lint = [{ id: "j", tool: "eslint", rule: "no-console", files: ["src/**"], message: "m" }];
    repo.write(".codeplumb/rules.json", JSON.stringify({ version: 2, lint }));
    const page = (await call(client, "codeplumb_rules_audit_status", { file: "CLAUDE.md" })).json as {
      untrusted_rules: { id: string }[];
    };
    const propose = async (id: string) =>
      (
        await call(client, "codeplumb_rules_audit_submit", {
          apply: true,
          proposals: [
            {
              rule_id: page.untrusted_rules[0]?.id,
              class: "judgment",
              judgment: { id, files: ["src/**"], text: "x" },
            },
          ],
        })
      ).json as { rejected: { reason: string }[] };
    expect((await propose("j")).rejected[0]?.reason).toContain("already used");
    expect((await propose("k")).rejected).toEqual([]);
    expect(JSON.parse(readFileSync(join(repo.dir, ".codeplumb/rules.json"), "utf8")).lint).toEqual(lint);
  });
});
