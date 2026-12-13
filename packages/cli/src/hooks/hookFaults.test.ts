import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexRepo, resolvePaths } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HookHost } from "./postToolUse.js";
import { assertTempHome } from "./testkit.js";
import { runWrapped } from "./wrapper.js";

interface Fx {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<Fx>;
};

let fx: Fx;
let data: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  data = mkdtempSync(join(realpathSync(tmpdir()), "codeplumb-hook-faults-"));
  env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
  delete env.CODEX_HOME;
  assertTempHome(env.HOME);
  fx = await materializeFixture("pnpm-turbo");
  await indexRepo(resolvePaths(fx.dir, env), { layer: "main" });
});
afterEach(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx?.cleanup();
});

const logsDir = (): string => resolvePaths(fx.dir, env).logsDir;
const hookLog = (): string[] => {
  const file = join(logsDir(), "hooks.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
};
const run = (name: string, stdin: string | undefined, host?: HookHost) =>
  runWrapped({ name, args: [], cwd: fx.dir, env, errOut: () => undefined, stdin, host });
const REL = "apps/web/src/lib/db.ts";
const edit = (text: string) => {
  writeFileSync(join(fx.dir, REL), text);
  return run(
    "post-tool-use",
    JSON.stringify({
      session_id: "s1",
      cwd: fx.dir,
      tool_name: "Write",
      tool_input: { file_path: join(fx.dir, REL) },
    }),
  );
};
const stop = () => run("stop", JSON.stringify({ session_id: "s1", cwd: fx.dir }));

describe("a hook whose input cannot be read", () => {
  const hosts: (HookHost | undefined)[] = [undefined, "codex", "antigravity", "grok"];
  for (const name of ["post-tool-use", "stop"]) {
    for (const host of hosts) {
      for (const [label, stdin] of [
        ["empty", ""],
        ["not JSON", "{not json"],
      ] as const) {
        it(`${name} (${host ?? "claude"}) with ${label} input exits 0, finds nothing and logs one line`, async () => {
          const out = await run(name, stdin, host);
          expect(out.exitCode).toBe(0);
          expect(out.stdout === undefined || out.stdout === "{}").toBe(true);
          const lines = hookLog();
          expect(lines).toHaveLength(1);
          expect(lines[0]).toContain(` ${name} `);
          expect(lines[0]).toContain(label === "empty" ? "empty input" : "input is not valid JSON");
        });
      }
    }
  }

  it("valid JSON for a tool that is not an edit stays silent", async () => {
    await run("post-tool-use", JSON.stringify({ tool_name: "Read", tool_input: {}, cwd: fx.dir }));
    expect(hookLog()).toEqual([]);
  });
});

describe("an invalid .codeplumb/rules.json", () => {
  it("is named in the Stop note and in the hook log, and the hook still exits 0", async () => {
    mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
    writeFileSync(join(fx.dir, ".codeplumb/rules.json"), "{not json");
    await edit("export const handle = 1;\n");
    const out = await stop();
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toContain(".codeplumb/rules.json cannot be read");
    expect(out.stdout).not.toContain("not json"); // text of the file never reaches the note
    expect(hookLog().filter((l) => l.includes("rules file cannot be read"))).toHaveLength(1);
  });

  it("keeps control characters and escape bytes of the file out of the hook log", async () => {
    mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
    writeFileSync(
      join(fx.dir, ".codeplumb/rules.json"),
      JSON.stringify({ version: 1, groups: [{ id: "bad\r\u001b[31mid\u0007", selectors: 5 }] }),
    );
    await edit("export const handle = 1;\n");
    await stop();
    const log = readFileSync(join(logsDir(), "hooks.log"), "utf8");
    expect(log).toContain("rules file cannot be read");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
    expect(log).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
  });

  it("says nothing when the file is valid or missing", async () => {
    await edit("export const handle = 1;\n");
    expect((await stop()).stdout ?? "").not.toContain("rules.json");
    expect(hookLog()).toEqual([]);
  });
});

describe("a catch log that cannot be written", () => {
  it.skipIf(process.getuid?.() === 0)(
    "logs one line, keeps exit 0 and still prints the finding",
    async () => {
      mkdirSync(logsDir(), { recursive: true });
      const file = join(logsDir(), "catches.jsonl");
      writeFileSync(file, "");
      chmodSync(file, 0o400);
      await edit('import { db } from "@acme/db";\nexport const handle = db;\n');
      const out = await stop();
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toContain("@acme/db");
      const lines = hookLog().filter((l) => l.includes("catch log not written"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(" stop ");
    },
  );
});
