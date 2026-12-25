// Runs one recipe on fixtures/trpc-spike and prints what the engine and the client matcher make of it.
// Usage (from the repo root): pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/<file>.json [fixture dir]
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { clientsAdapter, recipeAdapter } from "../../../packages/core/src/adapters/index.ts";
import { dumpGraph, indexRepo } from "../../../packages/core/src/indexer.ts";
import { resolvePaths } from "../../../packages/core/src/paths/index.ts";
import { checkRecipeText } from "../../../packages/core/src/recipe/check.ts";
import { recipeGraph } from "../../../packages/core/src/recipe/gate.ts";
import { openStore } from "../../../packages/core/src/store/index.ts";

const recipePath = resolve(process.argv[2] ?? "");
const fixture = resolve(process.argv[3] ?? "fixtures/trpc-spike");

// A throwaway git repo with the fixture and the recipe committed as .codeplumb/recipe.json.
const parent = mkdtempSync(join(tmpdir(), "trpc-spike-"));
const dir = join(parent, "trpc-spike");
cpSync(fixture, dir, { recursive: true });
rmSync(join(dir, "recipes"), { recursive: true, force: true });
mkdirSync(join(dir, ".codeplumb"), { recursive: true });
const text = readFileSync(recipePath, "utf8");
writeFileSync(join(dir, ".codeplumb/recipe.json"), text);
const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
git(["init", "-q", "-b", "main"]);
git(["config", "user.name", "spike"]);
git(["config", "user.email", "spike@example.invalid"]);
git(["config", "commit.gpgsign", "false"]);
git(["add", "-A", "-f"]);
git(["commit", "-q", "-m", "fixture"]);
const data = mkdtempSync(join(tmpdir(), "trpc-spike-data-"));
const paths = resolvePaths(dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });

try {
  console.log("== rules (matches in the fixture, examples)");
  for (const r of checkRecipeText(paths, text).rules) {
    console.log(
      `  ${r.id}: valid=${r.valid} matches=${r.matches} examples=${r.examples.passed}/${r.examples.failed.length} failed`,
    );
  }
  const g = await recipeGraph(paths, text);
  console.log(`== recipe nodes: ${g.nodes.length}`);
  for (const n of g.nodes) console.log(`  ${n.kind} ${n.label}  ${n.file}  [${n.rules.join(",")}]`);
  console.log(`== request sites: ${(g.requests ?? []).length}`);
  for (const q of g.requests ?? []) {
    console.log(
      `  ${q.file}:${q.line} methods=${JSON.stringify(q.methods)} paths=${JSON.stringify(q.paths)} unreadable=${q.unreadable ?? "-"}`,
    );
  }
  const r = await indexRepo(paths, { layer: "main", adapters: [recipeAdapter, clientsAdapter] });
  console.log(`== notes: ${r.recipeNotes.filter((n) => !n.includes("no lock file")).join(" | ") || "-"}`);
  const store = openStore(paths.dbPath);
  const d = dumpGraph(store);
  store.close();
  console.log("== client matcher: gaps (client_call nodes)");
  for (const n of d.adapterNodes ?? []) {
    if (n.kind === "client_call")
      console.log(
        `  ${n.label} reason=${String(n.data.reason)} lines=${JSON.stringify(n.data.lines ?? [n.data.line])}`,
      );
  }
  const links = d.edges.filter((e) => e.kind === "requests");
  console.log(`== client matcher: linked calls (requests edges): ${links.length}`);
  for (const e of links) console.log(`  ${e.src} -> ${e.dst} (${e.confidence})`);
} finally {
  rmSync(parent, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
}
