// `pnpm release:marketplace <version>`: points the public marketplace (.claude-plugin/marketplace.json, name
// `codeplumb`) at the plugin zip of a release: the GitHub release asset codeplumb-plugin-<version>.zip, pinned by the
// sha256 in dist/codeplumb-plugin-<version>.zip.sha256 (written by `pnpm release` / `pnpm release:pack`). Run it only
// after the release and its assets are uploaded, in its own PR: the marketplace must never point at a missing asset.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = "jbknick/codeplumb";
export const MARKETPLACE = "codeplumb";
const VERSION = /^\d+\.\d+\.\d+$/;

export interface MarketplaceEntrySource {
  source: "archive";
  url: string;
  sha256: string;
}

/** The release asset URL of the plugin zip of `version`. */
export function pluginZipUrl(version: string): string {
  return `https://github.com/${REPO}/releases/download/v${version}/codeplumb-plugin-${version}.zip`;
}

/** The marketplace file for one release of the plugin zip. */
export function marketplaceJson(version: string, sha256: string): string {
  if (!VERSION.test(version)) throw new Error(`not a release version: ${version}`);
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`not a sha256: ${sha256}`);
  const doc = {
    name: MARKETPLACE,
    owner: { name: "jbknick" },
    description:
      "CodePlumb: an AI plugin that pairs Claude Code with deterministic checks to keep a codebase healthy and its architecture in place",
    plugins: [
      {
        name: "codeplumb",
        description:
          "Pairs Claude Code with deterministic checks to keep a codebase healthy and its architecture in place",
        source: { source: "archive", url: pluginZipUrl(version), sha256 } satisfies MarketplaceEntrySource,
      },
    ],
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** Rewrite `<root>/.claude-plugin/marketplace.json` from `<root>/dist/codeplumb-plugin-<version>.zip.sha256`. */
export function writeMarketplace(root: string, version: string): { file: string; sha256: string } {
  const shaFile = join(root, "dist", `codeplumb-plugin-${version}.zip.sha256`);
  let line: string;
  try {
    line = readFileSync(shaFile, "utf8");
  } catch {
    throw new Error(`${shaFile} is missing: run pnpm release:pack on the tagged commit v${version} first`);
  }
  const [sha256, name] = line.trim().split(/\s+/);
  if (name !== `codeplumb-plugin-${version}.zip`)
    throw new Error(`${shaFile} names ${name}, not the v${version} zip`);
  const file = join(root, ".claude-plugin", "marketplace.json");
  writeFileSync(file, marketplaceJson(version, sha256 ?? ""));
  return { file, sha256: sha256 ?? "" };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = process.argv[2];
  if (!version) {
    console.error("Usage: pnpm release:marketplace <version>");
    process.exit(2);
  }
  try {
    const { file, sha256 } = writeMarketplace(process.cwd(), version);
    console.log(`${file}: codeplumb@${MARKETPLACE} -> ${pluginZipUrl(version)} (sha256 ${sha256})`);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
