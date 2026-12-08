import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let cached: string | undefined;

/**
 * The version of this build, read from the same file `codeplumb --version` reads: the plugin's
 * `.claude-plugin/plugin.json`. In a release (the plugin zip, the npm package, the release tarball) the code is bundled
 * into `<plugin>/dist/`, so that file is one level up; in a source checkout it is under `plugin/`. Walks up from this
 * file to the first one that holds a version. `0.0.0` when none is found.
 */
export function clientVersion(): string {
  cached ??= versionFrom(dirname(fileURLToPath(import.meta.url)));
  return cached;
}

/** `clientVersion` for code that sits in `start` (exported for tests of the release layouts). */
export function versionFrom(start: string): string {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    for (const rel of [".claude-plugin/plugin.json", "plugin/.claude-plugin/plugin.json"]) {
      try {
        const v = (JSON.parse(readFileSync(join(dir, rel), "utf8")) as { version?: unknown }).version;
        if (typeof v === "string" && /^\d+\.\d+\.\d+/.test(v)) return v;
      } catch {
        // not here: keep walking up
      }
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return "0.0.0";
}

/** The `User-Agent` every request to a team server carries: `codeplumb/<version>`. */
export function clientUserAgent(): string {
  return `codeplumb/${clientVersion()}`;
}
