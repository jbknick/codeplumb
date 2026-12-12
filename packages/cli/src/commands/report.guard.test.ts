import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const packagesDir = join(here, "..", "..", "..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return full.endsWith(".ts") && !full.endsWith(".test.ts") ? [full] : [];
  });
}

/** Counts leave the machine only from `report send` and `team pull`: no hook and no MCP code may reach the send code. */
const SENDS =
  /\bsendDriftCounts\b|team\/counts(?:\.js)?["']|commands\/report(?:\.js)?["']|from ["']\.\/report(?:\.js)?["']/;

/** The files that must never import the send code, found under `root` (a copy of `packages/`). */
function guarded(root: string): string[] {
  return [
    ...sources(join(root, "cli", "src", "hooks")),
    join(root, "cli", "src", "commands", "hook.ts"),
    join(root, "cli", "src", "commands", "hooks.ts"),
    ...sources(join(root, "mcp", "src")),
  ];
}

const offenders = (root: string): string[] =>
  guarded(root)
    .filter((f) => SENDS.test(readFileSync(f, "utf8")))
    .map((f) => relative(root, f));

describe("counts are never sent from a hook or the MCP server", () => {
  it("none of the hook, hooks command or MCP files imports the send code", () => {
    const root = packagesDir;
    expect(guarded(root).length).toBeGreaterThan(10);
    expect(offenders(root)).toEqual([]);
  });

  it("a planted import in a temp copy is caught", () => {
    const tmp = mkdtempSync(join(tmpdir(), "codeplumb-counts-guard-"));
    try {
      for (const dir of ["cli/src/hooks", "cli/src/commands", "mcp/src"]) {
        cpSync(join(packagesDir, dir), join(tmp, dir), { recursive: true });
      }
      const planted = join(tmp, "mcp", "src", "team-pull.ts");
      writeFileSync(
        planted,
        `import { sendDriftCounts } from "@codeplumb/core";\n${readFileSync(planted, "utf8")}`,
      );
      const found = offenders(tmp);
      console.log(`planted import caught in: ${found.join(", ")}`);
      expect(found).toEqual([join("mcp", "src", "team-pull.ts")]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
