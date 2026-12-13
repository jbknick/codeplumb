import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "@codeplumb/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initRepo } from "./init.js";

interface Fixture {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFiles } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFiles: (files: Record<string, string>, repo?: string) => Promise<Fixture>;
};

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0)) await c();
});

/** Runs `init` on a temp repo of `files` and returns what it printed on stdout. */
async function initOut(files: Record<string, string>): Promise<string> {
  const fx = await materializeFiles(files);
  cleanups.push(() => fx.cleanup());
  const data = mkdtempSync(join(tmpdir(), "codeplumb-init-feedback-"));
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  mkdirSync(join(data, "home"), { recursive: true });
  const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  const out: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(process.stdout, "write").mockImplementation((c) => {
    out.push(String(c));
    return true;
  });
  await initRepo(paths, {}, { ...process.env, HOME: join(data, "home") });
  return out.join("");
}

describe("init output", () => {
  it("names the file that did not parse under the parse error count", async () => {
    const out = await initOut({
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      "src/ok.ts": "export const a = 1;\n",
      "src/broken.ts": "export const b = 2;\n{{{\n",
    });
    expect(out).toContain("parse errors:  1\n    src/broken.ts (");
    expect(out).not.toContain("src/ok.ts (");
  }, 60_000);

  it("says nothing could be inferred for a one-file repo with no imports", async () => {
    const out = await initOut({
      "package.json": JSON.stringify({ name: "solo", version: "1.0.0" }),
      "src/only.ts": "export const a = 1;\n",
    });
    expect(out).toContain("No rules could be inferred");
    expect(out).not.toContain("Inferred ");
  }, 60_000);
});
