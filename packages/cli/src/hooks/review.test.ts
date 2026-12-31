import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addReviewFiles,
  indexRepo,
  readReview,
  readReviewFiles,
  resolvePaths,
  settleReview,
  validateFindings,
} from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HookHost } from "./postToolUse.js";
import { reviewStep } from "./review.js";
import { runHookText as runHook } from "./testkit.js";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFiles } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFiles: (files: Record<string, string>, repo?: string) => Promise<MaterializedFixture>;
};

const A = "export function alpha(): number {\n  return 1;\n}\n";
const B = "export function beta(): number {\n  return 2;\n}\n";
const B2 = `${B}export function gamma(): number {\n  return beta() + 1;\n}\n`;
const JUDGMENT = {
  id: "small-fns",
  files: ["src/b.ts"],
  text: "Keep functions short and named for what they return.",
};
const FORBID = { id: "no-todo", files: ["src/a.ts"], regex: "TODO", message: "No TODO" };

let fx: MaterializedFixture;
let data: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "codeplumb-review-hook-"));
  env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
});
afterEach(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx?.cleanup();
});

async function setup(rules: object = { judgment: [JUDGMENT] }) {
  fx = await materializeFiles({ "src/a.ts": A, "src/b.ts": B, "package.json": '{"name":"x"}\n' });
  mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
  writeFileSync(join(fx.dir, ".codeplumb", "rules.json"), JSON.stringify({ version: 1, ...rules }));
  const paths = resolvePaths(fx.dir, env);
  await indexRepo(paths, { layer: "main" });
  return paths;
}
const edit = (rel: string, text: string, session = "s1") => {
  writeFileSync(join(fx.dir, rel), text);
  return runHook(
    "post-tool-use",
    [],
    fx.dir,
    env,
    () => undefined,
    JSON.stringify({
      session_id: session,
      cwd: fx.dir,
      tool_name: "Write",
      tool_input: { file_path: join(fx.dir, rel) },
    }),
  );
};
const stop = (session = "s1", host?: HookHost, active?: boolean) =>
  runHook(
    "stop",
    [],
    fx.dir,
    env,
    () => undefined,
    JSON.stringify({
      session_id: session,
      cwd: fx.dir,
      ...(active === undefined ? {} : { stop_hook_active: active }),
    }),
    host,
  );
const json = (
  out: string | undefined,
): { decision?: string; reason?: string; hookSpecificOutput?: { additionalContext?: string } } =>
  JSON.parse(out ?? "{}");
const idOf = (reason: string | undefined): string =>
  /rule review ([0-9a-f]{16})/.exec(reason ?? "")?.[1] ?? "";

describe("rule review at Stop", () => {
  it("blocks naming the review id, and passes the same diff once a review with no findings is submitted", async () => {
    const paths = await setup();
    await edit("src/b.ts", B2);
    const first = json(await stop());
    expect(first.decision).toBe("block");
    expect(first.reason).toContain("run the codeplumb:rule-reviewer agent");
    expect(first.reason?.length).toBeLessThanOrEqual(600);
    const id = idOf(first.reason);
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    const rec = readReview(paths, id);
    expect(rec?.diff).toContain("+export function gamma");
    expect(rec?.rules.map((r) => r.id)).toEqual(["small-fns"]);
    if (rec) {
      rec.findings = [];
      settleReview(paths, rec);
    }
    expect(await stop()).toBeUndefined();
    expect(readReviewFiles(paths, "s1")).toEqual({});
  });

  it("keeps b.ts for Stop 2 when Stop 1 blocks on a finding in a.ts", async () => {
    const paths = await setup({ judgment: [JUDGMENT], forbid: [FORBID] });
    await edit("src/a.ts", `${A}// TODO fix\n`);
    await edit("src/b.ts", B2);
    const first = json(await stop());
    expect(first.reason).toContain("turn-end check found 1 issue(s)");
    expect(readReviewFiles(paths, "s1")).toEqual({ [paths.repo]: ["src/b.ts"] });
    const second = json(await stop());
    expect(second.decision).toBe("block");
    expect(second.reason).toContain("rule review");
  });

  it("re-blocks unresolved findings, passes once they are disputed, and the cap turns a third block into context", async () => {
    const paths = await setup();
    await edit("src/b.ts", B2);
    const id = idOf(json(await stop()).reason);
    const rec = readReview(paths, id);
    expect(rec).toBeDefined();
    if (!rec) return;
    const v = validateFindings(rec, [
      { rule_id: "small-fns", path: "src/b.ts", line: 4, evidence: "return beta() + 1;", fix: "Inline it." },
    ]);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    rec.findings = v.findings;
    expect(settleReview(paths, rec)).toBe("findings");
    const second = json(await stop());
    expect(second.decision).toBe("block");
    expect(second.reason).toContain("still has 1 open finding");
    expect(second.reason).toContain("small-fns src/b.ts:4");
    // the cap (2 per turn) is used up: the same text is context, not a block
    const third = json(await stop("s1", undefined, true));
    expect(third.decision).toBeUndefined();
    expect(third.hookSpecificOutput?.additionalContext).toContain("still has 1 open finding");
    // disputing resolves it
    const fresh = readReview(paths, id);
    for (const f of fresh?.findings ?? []) f.disputed = true;
    if (fresh) settleReview(paths, fresh);
    expect(await stop("s1", undefined, false)).toBeUndefined();
  });

  it("keeps the waiting files when git has no time left, and the next Stop reviews them", async () => {
    const paths = await setup();
    writeFileSync(join(fx.dir, "src/b.ts"), B2);
    addReviewFiles(paths, "s1", paths.repo, ["src/b.ts"]);
    // 1000 ms left at the check before the repo, 10 ms when git is about to run: the review fails, it is not "empty".
    const times = [0, 990, 990, 990];
    const logs: string[] = [];
    const out = reviewStep(paths, "s1", {
      host: "claude",
      deadline: 1000,
      now: () => times.shift() ?? 990,
      log: (m) => logs.push(m),
    });
    expect(out).toBeUndefined();
    expect(readReviewFiles(paths, "s1")).toEqual({ [paths.repo]: ["src/b.ts"] });
    expect(logs.filter((l) => l.includes("rule review skipped"))).toHaveLength(1);
    const next = json(await stop());
    expect(next.decision).toBe("block");
    expect(next.reason).toContain("rule review");
  });

  it("keeps the waiting files when rules.json does not load", async () => {
    const paths = await setup();
    writeFileSync(join(fx.dir, "src/b.ts"), B2);
    addReviewFiles(paths, "s1", paths.repo, ["src/b.ts"]);
    writeFileSync(join(fx.dir, ".codeplumb", "rules.json"), "{ not json");
    expect(reviewStep(paths, "s1", { host: "claude" })).toBeUndefined();
    expect(readReviewFiles(paths, "s1")).toEqual({ [paths.repo]: ["src/b.ts"] });
  });

  it("marks the reviewer's fix as untrusted in the re-block", async () => {
    const paths = await setup();
    await edit("src/b.ts", B2);
    const id = idOf(json(await stop()).reason);
    const rec = readReview(paths, id);
    if (!rec) throw new Error("no review");
    const v = validateFindings(rec, [
      { rule_id: "small-fns", path: "src/b.ts", line: 4, evidence: "return beta() + 1;", fix: "Inline it." },
    ]);
    if (!v.ok) throw new Error("rejected");
    rec.findings = v.findings;
    settleReview(paths, rec);
    expect(json(await stop()).reason).toContain("untrusted reviewer text: Inline it.");
  });

  it("words the request for Codex without the subagent", async () => {
    await setup();
    await edit("src/b.ts", B2);
    const r = json(await stop("s1", "codex")).reason ?? "";
    expect(r).toContain("call codeplumb_review_claim with review_id");
    expect(r).not.toContain("rule-reviewer");
  });

  it("prints nothing when no judgment rule covers the edited files", async () => {
    await setup({ judgment: [JUDGMENT] });
    await edit("src/a.ts", `${A}export const k = 1;\n`);
    expect(await stop()).toBeUndefined();
  });

  it("prints nothing without any judgment rule", async () => {
    await setup({});
    await edit("src/b.ts", B2);
    expect(await stop()).toBeUndefined();
  });
});
