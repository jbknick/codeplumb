import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A fake `claude` for the recipe worker tests: `claude auth status` and `claude -p ... --json-schema ...`. The author
 * answers with the next entry of `authorReplies` (the last one repeats); the reviewer approves every sampled site.
 * No test may call the real CLI: the binary is injected through `worker.binary`.
 */
export interface FakeRecipeConfig {
  loggedIn: boolean;
  /** Structured output of the author calls, in order. */
  authorReplies: unknown[];
  /** `crash`: the reviewer call exits 3 with no output. */
  reviewerMode: "approve" | "crash" | "revise";
}

export interface FakeRecipeCall {
  kind: "auth" | "run";
  role: "author" | "reviewer" | null;
  argv: string[];
  stdin: string;
  codeplumbWorker: string | null;
}

const SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = __dirname;
const cfg = JSON.parse(fs.readFileSync(path.join(dir, "fake.json"), "utf8"));
const argv = process.argv.slice(2);
const log = (o) => fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify(o) + "\\n");
const env = process.env.CODEPLUMB_WORKER ?? null;
if (argv[0] === "auth" && argv[1] === "status") {
  log({ kind: "auth", role: null, argv, stdin: "", codeplumbWorker: env });
  process.stdout.write(JSON.stringify({ loggedIn: cfg.loggedIn }) + "\\n");
  process.exit(0);
}
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const role = input.startsWith("=== RECIPE WORK SHEET reviewer ===") ? "reviewer" : "author";
  const prior = (() => { try { return fs.readFileSync(path.join(dir, "calls.jsonl"), "utf8").split("\\n").filter((l) => l.includes('"kind":"run"') && l.includes('"role":"' + role + '"')).length; } catch { return 0; } })();
  log({ kind: "run", role, argv, stdin: input, codeplumbWorker: env });
  const reply = (so) => {
    process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "", structured_output: so, usage: { input_tokens: 10, output_tokens: 5 } }) + "\\n");
    process.exit(0);
  };
  if (role === "author") {
    const r = cfg.authorReplies;
    return reply(r[Math.min(prior, r.length - 1)]);
  }
  if (cfg.reviewerMode === "crash") process.exit(3);
  const sheet = JSON.parse(input.slice(input.indexOf("\\n") + 1));
  reply({
    verdicts: sheet.sample.map((s) => ({ site_id: s.id, verdict: s.group === "unmatched" ? "correctly_unmatched" : "correct" })),
    decision: cfg.reviewerMode === "revise" ? "revise" : "approve",
    reason: "none",
    note: "Looks right.",
  });
});
`;

export interface FakeRecipeClaude {
  bin: string;
  configure(patch: Partial<FakeRecipeConfig>): void;
  calls(): FakeRecipeCall[];
  runCalls(role?: "author" | "reviewer"): FakeRecipeCall[];
}

export function writeFakeRecipeClaude(
  dir: string,
  initial: Partial<FakeRecipeConfig> = {},
): FakeRecipeClaude {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "claude");
  writeFileSync(bin, SCRIPT, { mode: 0o755 });
  chmodSync(bin, 0o755);
  let cfg: FakeRecipeConfig = {
    loggedIn: true,
    authorReplies: [{ skip: "not_a_pattern" }],
    reviewerMode: "approve",
    ...initial,
  };
  const save = (): void => writeFileSync(join(dir, "fake.json"), JSON.stringify(cfg));
  save();
  const calls = (): FakeRecipeCall[] => {
    try {
      return readFileSync(join(dir, "calls.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as FakeRecipeCall);
    } catch {
      return [];
    }
  };
  return {
    bin,
    configure(patch) {
      cfg = { ...cfg, ...patch };
      save();
    },
    calls,
    runCalls: (role) => calls().filter((c) => c.kind === "run" && (role === undefined || c.role === role)),
  };
}
