// Runs the recipe gate on one recipe, as the engine would before accepting it, and prints one line per rule.
// Usage (from the repo root): pnpm exec tsx docs/spikes/trpc-recipe/gate.mts fixtures/trpc-spike/recipes/<file>.json <fixture dir>
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolvePaths } from "../../../packages/core/src/paths/index.ts";
import { runGate } from "../../../packages/core/src/recipe/gate.ts";

const recipePath = resolve(process.argv[2]);
const fixture = resolve(process.argv[3]);
const parent = mkdtempSync(join(tmpdir(), "g-"));
const dir = join(parent, "r");
cpSync(fixture, dir, { recursive: true });
rmSync(join(dir, "recipes"), { recursive: true, force: true });
mkdirSync(join(dir, ".codeplumb"), { recursive: true });
const text = readFileSync(recipePath, "utf8");
writeFileSync(join(dir, ".codeplumb/recipe.json"), text);
const git = (a: string[]) => execFileSync("git", a, { cwd: dir });
git(["init", "-q", "-b", "main"]);
git(["config", "user.name", "s"]);
git(["config", "user.email", "s@e.invalid"]);
git(["config", "commit.gpgsign", "false"]);
git(["add", "-A", "-f"]);
git(["commit", "-q", "-m", "f"]);
const data = mkdtempSync(join(tmpdir(), "gd-"));
const paths = resolvePaths(dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
const rep = await runGate(paths, text, { origin: "human", minMatches: 1 });
for (const r of rep.rules)
  console.log(
    r.id,
    "passed=" + r.passed,
    "failed=" + r.failed.join(","),
    "matches=" + r.matches,
    "emits=" + r.emits,
    "unreadable=" + r.unreadable,
  );
rmSync(parent, { recursive: true, force: true });
rmSync(data, { recursive: true, force: true });
