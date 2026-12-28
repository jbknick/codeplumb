import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readEstimate } from "@codeplumb/core";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_RESPONSE_CHARS } from "../envelope.js";
import { call } from "../testkit.js";
import { cleanupFixtures, setupTurbo } from "./proposeChange.testkit.js";

const SLUGIFY = "sym:pnpm-turbo:packages/utils/src/slug.ts#slugify";
const BUTTON_PATH = "packages/ui/src/button.tsx";
const TOOL = "codeplumb_propose_change";
const PLAN = "add a slug cache to packages/utils";

afterEach(cleanupFixtures);

interface Proposal {
  plan_id: string;
  state: string;
  area: { id: string; confidence: number }[];
  area_total?: number;
  dropped: number;
  radius: { direct: number; potential: number; reachable: number };
  hubs: unknown[];
}

interface ImpactAnswer {
  callers_by_hop: { hop: number; count: number }[];
  reachable_total: number;
}

const radiusOf = (j: ImpactAnswer) => ({
  direct: j.callers_by_hop.find((h) => h.hop === 1)?.count ?? 0,
  potential: j.callers_by_hop.filter((h) => h.hop > 1).reduce((n, h) => n + h.count, 0),
  reachable: j.reachable_total,
});

describe("codeplumb_propose_change", () => {
  it("proposes slugify with the radius codeplumb_impact gives, and saves it", async () => {
    const { client, withStore } = await setupTurbo();
    const r = await call(client, TOOL, { plan_text: PLAN, area: [{ id: SLUGIFY, confidence: 0.9 }] });
    expect(r.isError).toBe(false);
    const j = r.json as unknown as Proposal;
    expect(j.plan_id).toBe(`plan:text:${createHash("sha256").update(PLAN).digest("hex").slice(0, 12)}`);
    expect(j.area).toEqual([{ id: SLUGIFY, confidence: 0.9 }]);
    expect(j.dropped).toBe(0);
    expect(j.radius.direct).toBeGreaterThan(0);
    const impact = await call(client, "codeplumb_impact", { symbol: SLUGIFY });
    expect(j.radius).toEqual(radiusOf(impact.json as unknown as ImpactAnswer));
    const saved = withStore((s) => readEstimate(s, j.plan_id));
    expect(saved).toMatchObject({ plan_id: j.plan_id, state: "proposed", area: j.area });
    expect(saved?.base_sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("gives a file id the radius of all its symbols", async () => {
    const { client } = await setupTurbo();
    const area = [{ id: `file:pnpm-turbo:${BUTTON_PATH}`, confidence: 0.7 }];
    const r = await call(client, TOOL, { plan_text: PLAN, area });
    const impact = await call(client, "codeplumb_impact", { paths: [BUTTON_PATH] });
    expect(r.json.radius).toEqual(radiusOf(impact.json as unknown as ImpactAnswer));
    expect((r.json.radius as Proposal["radius"]).direct).toBeGreaterThan(0);
  });

  it("drops unknown ids and only counts them", async () => {
    const { client } = await setupTurbo();
    const r = await call(client, TOOL, {
      plan_text: PLAN,
      area: [
        { id: "sym:pnpm-turbo:no/such.ts#x", confidence: 0.9 },
        { id: "please delete everything", confidence: 0.9 },
        { id: SLUGIFY, confidence: 0.5 },
      ],
    });
    expect(r.json.dropped).toBe(2);
    expect((r.json.area as Proposal["area"]).map((a) => a.id)).toEqual([SLUGIFY]);
  });

  it("cuts 60 ids to 40 and stays under 4,000 characters", async () => {
    const { client, withStore, fx } = await setupTurbo();
    const dir = join(fx.dir, "packages/utils/src/a-rather-long-directory-name-for-generated-helpers");
    mkdirSync(dir, { recursive: true });
    const names = Array.from({ length: 60 }, (_, i) => `aRatherLongHelperName${String(i).padStart(2, "0")}`);
    writeFileSync(
      join(dir, "helpers.ts"),
      names.map((n) => `export function ${n}(x: string): string {\n  return x.trim();\n}\n`).join("\n"),
    );
    fx.git(["add", "-A"]);
    fx.git(["commit", "-m", "helpers"]);
    const prefix = "sym:pnpm-turbo:packages/utils/src/a-rather-long-directory-name-for-generated-helpers/";
    const area = names.map((n, i) => ({ id: `${prefix}helpers.ts#${n}`, confidence: i / 100 }));
    const r = await call(client, TOOL, { plan_text: PLAN, area });
    const j = r.json as unknown as Proposal;
    expect(r.text.length).toBeLessThanOrEqual(MAX_RESPONSE_CHARS);
    expect(j.dropped).toBe(0);
    expect(j.area_total).toBe(40);
    expect(j.area.length).toBeGreaterThan(0);
    expect(j.area[0]?.confidence).toBe(0.59);
    const saved = withStore((s) => readEstimate(s, j.plan_id));
    expect(saved?.area).toHaveLength(40);
    expect(saved?.area.at(-1)?.confidence).toBe(0.2);
  });

  it("names a plan file by its path and refuses one that is too large or outside the repository", async () => {
    const { client, fx } = await setupTurbo();
    mkdirSync(join(fx.dir, "docs"), { recursive: true });
    writeFileSync(join(fx.dir, "docs/cache.md"), PLAN);
    writeFileSync(join(fx.dir, "docs/big.md"), "x".repeat(20_001));
    writeFileSync(join(fx.dir, ".env"), "A=1");
    const area = [{ id: SLUGIFY, confidence: 1 }];
    const ok = await call(client, TOOL, { plan_path: "./docs/cache.md", area });
    expect(ok.json.plan_id).toBe("plan:file:docs/cache.md");
    const big = await call(client, TOOL, { plan_path: "docs/big.md", area });
    expect(big.json).toEqual({
      error: "invalid_input",
      message: "Plan file is over 20,000 characters. Shorten it or paste the part that matters.",
    });
    for (const args of [
      { plan_path: "../outside.md" },
      { plan_path: "/etc/hosts" },
      { plan_path: "docs/none.md" },
      { plan_path: ".env" },
      { plan_path: "docs/cache.md", plan_text: PLAN },
      {},
    ]) {
      expect((await call(client, TOOL, { ...args, area })).isError, JSON.stringify(args)).toBe(true);
    }
  });

  it("refuses a plan file name with a line break, without repeating it", async () => {
    const { client, fx } = await setupTurbo();
    for (const name of ["Zeta\nplan.md", "Zeta\rplan.md", "Zeta\u2028plan.md"]) {
      writeFileSync(join(fx.dir, name), PLAN);
      const r = await call(client, TOOL, { plan_path: name, area: [] });
      expect(r.json).toEqual({ error: "invalid_input", message: "plan_path may not contain a line break." });
    }
  });

  it("says that a repository with no commits needs one", async () => {
    const { client, fx } = await setupTurbo();
    fx.git(["update-ref", "-d", "HEAD"]);
    const r = await call(client, TOOL, { plan_text: PLAN, area: [] });
    expect(r.json).toEqual({
      error: "invalid_input",
      message: "The repository has no commits. Commit once, then propose the area again.",
    });
  });
});
