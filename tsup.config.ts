import { cpSync, mkdirSync, rmSync } from "node:fs";
import { defineConfig } from "tsup";

/** The bundles of the plugin. The e2e tests build the same entries through scripts/testBundle.ts. */
export const entry = {
  // What bin/codeplumb runs: checks Node and installs the native dependencies of an installed plugin, then imports cli.js.
  bootstrap: "packages/core/src/deps/bootstrap.ts",
  cli: "packages/cli/src/main.ts",
  // What .mcp.json starts: waits for the same install, then imports mcp-server.js.
  mcp: "packages/core/src/deps/mcpLoader.ts",
  "mcp-server": "packages/mcp/src/main.ts",
  // The pull request comment script of the GitHub Action (#282); only node built-ins, so it needs no external.
  action: "action/src/main.ts",
  // The upload step of the Action: sends the main graph or a pull request's change set to a team server.
  upload: "action/src/upload-main.ts",
  // The gate step of the Action: `codeplumb check` against the base commit's policy; its exit code is the job's result.
  check: "action/src/check-main.ts",
  // The landing order step of the Action (`landing-order: block`): one check run per open head commit.
  "landing-order": "action/src/landing-order-main.ts",
};

/** The headless worker reads its system prompt from <bundle dir>/prompts/ (same relative path as in the source tree). */
export function copyPrompts(outDir: string, root = "."): void {
  cpSync(`${root}/packages/core/src/describe/prompts`, `${outDir}/prompts`, { recursive: true });
}

/**
 * The manifests of the native dependency sets (spec section 1, "Releases"): scripts/release-deps/<set>/ is copied to
 * plugin/deps/<set>/ (package.json and package-lock.json), which an installed plugin installs from on first use. They sit
 * under deps/ because Claude Code runs its own `npm install --ignore-scripts` when the plugin root has a package.json.
 */
export function copyDepsManifests(pluginDir: string, root = "."): void {
  for (const set of ["core", "embed"]) {
    rmSync(`${pluginDir}/deps/${set}`, { recursive: true, force: true });
    mkdirSync(`${pluginDir}/deps/${set}`, { recursive: true });
    for (const file of ["package.json", "package-lock.json"])
      cpSync(`${root}/scripts/release-deps/${set}/${file}`, `${pluginDir}/deps/${set}/${file}`);
  }
}

/** Native and optional packages stay outside the bundle and resolve from node_modules at run time. */
export const external = [
  "better-sqlite3",
  "sqlite-vec",
  "oxc-parser",
  "oxc-resolver",
  "@ast-grep/napi",
  "@ast-grep/lang-csharp",
  "@ast-grep/lang-go",
  "@ast-grep/lang-java",
  "@ast-grep/lang-python",
  "@ast-grep/lang-rust",
  "@huggingface/transformers",
  "onnxruntime-node",
];

/**
 * The PostHog project key of the usage analytics (`packages/core/src/telemetry`): public and write-only. Only this
 * build defines it, so a run from source or a test bundle has no key and cannot send.
 */
const POSTHOG_KEY = "phc_Buzi9a57ApuonJHmA9kqLyJsySjRw6rmFShoxNkWuzoc";

export default defineConfig({
  entry,
  define: { __CODEPLUMB_POSTHOG_KEY__: JSON.stringify(POSTHOG_KEY) },
  outDir: "plugin/dist",
  format: ["esm"],
  target: "node22",
  platform: "node",
  clean: true,
  onSuccess: async () => {
    copyPrompts("plugin/dist");
    copyDepsManifests("plugin");
  },
  external,
});
