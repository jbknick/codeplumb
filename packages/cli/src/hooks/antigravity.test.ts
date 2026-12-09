import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexRepo, openStore, resolvePaths } from "@codeplumb/core";
import { afterEach, describe, expect, it } from "vitest";
import { parsePostToolInput, parseSessionStartInput, parseStopInput } from "./postToolUse.js";
import { INIT_REMINDER } from "./sessionStart.js";
import { runHookText as runHook } from "./testkit.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), "codeplumb-agy-hook-"));
  dirs.push(d);
  return d;
}

function initRepo(dir: string): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"name":"demo","private":true}\n');
  writeFileSync(
    join(dir, "src/slug.ts"),
    [
      "export function slugify(input: string): string {",
      "  const trimmed = input.trim().toLowerCase();",
      '  const dashed = trimmed.replace(/\\s+/g, "-");',
      '  return dashed.replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-");',
      "}",
      "",
    ].join("\n"),
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
}

describe("Antigravity hook parsers and path env", () => {
  it("resolves PLUGIN_DATA and CODEPLUMB_DATA_DIR in resolvePaths", () => {
    const root = makeTmp();
    const repo = join(root, "repo");
    const pluginData = join(root, "agy-data");
    const genericData = join(root, "generic-data");
    initRepo(repo);
    expect(
      resolvePaths(repo, { HOME: join(root, "home"), PLUGIN_DATA: pluginData }).dataDir.startsWith(
        join(pluginData, "repos"),
      ),
    ).toBe(true);
    expect(
      resolvePaths(repo, { HOME: join(root, "home"), CODEPLUMB_DATA_DIR: genericData }).dataDir.startsWith(
        join(genericData, "repos"),
      ),
    ).toBe(true);
  });

  it("parses Antigravity camelCase SessionStart, PostToolUse, and Stop inputs", () => {
    expect(
      parseSessionStartInput(
        JSON.stringify({ conversationId: "c1", workspacePaths: ["/repo"], hookEventName: "SessionStart" }),
      ),
    ).toEqual({ cwd: "/repo", host: "antigravity" });

    expect(
      parsePostToolInput(
        JSON.stringify({
          conversationId: "c1",
          cwd: "/repo",
          toolCall: { name: "write_file", args: { Path: "/repo/src/a.ts" } },
        }),
      ),
    ).toEqual({
      toolName: "write_file",
      filePath: "/repo/src/a.ts",
      cwd: "/repo",
      sessionId: "c1",
      host: "antigravity",
    });

    expect(
      parseStopInput(JSON.stringify({ conversationId: "c1", cwd: "/repo", continuationActive: true })),
    ).toEqual({
      sessionId: "c1",
      cwd: "/repo",
      host: "antigravity",
      continuationActive: true,
    });
  });

  it("formats SessionStart, PostToolUse, and Stop outputs for Antigravity", async () => {
    const root = makeTmp();
    const repo = join(root, "repo");
    const pluginData = join(root, "agy-data");
    const pluginCwd = join(root, "plugin-dir");
    mkdirSync(pluginCwd, { recursive: true });
    initRepo(repo);
    const env = { HOME: join(root, "home"), PLUGIN_DATA: pluginData };

    // SessionStart before indexing: returns injectSteps with INIT_REMINDER, using stdin.cwd (not pluginCwd)
    const startRaw = await runHook(
      "session-start",
      [],
      pluginCwd,
      env,
      () => {},
      JSON.stringify({ conversationId: "conv-1", cwd: repo, hookEventName: "SessionStart" }),
      "antigravity",
    );
    expect(JSON.parse(startRaw ?? "")).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: INIT_REMINDER } }],
    });

    // Index the repo, then write a duplicate function
    const paths = resolvePaths(repo, env);
    await indexRepo(paths, { layer: "main" });
    const dupPath = join(repo, "src/dup.ts");
    writeFileSync(
      dupPath,
      [
        "export function slugifyCopy(input: string): string {",
        "  const trimmed = input.trim().toLowerCase();",
        '  const dashed = trimmed.replace(/\\s+/g, "-");',
        '  return dashed.replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-");',
        "}",
        "",
      ].join("\n"),
    );

    // PostToolUse records the edit and returns "{}"
    const postRaw = await runHook(
      "post-tool-use",
      [],
      pluginCwd,
      env,
      () => {},
      JSON.stringify({
        conversationId: "conv-1",
        cwd: repo,
        toolCall: { name: "write_file", args: { Path: dupPath } },
      }),
      "antigravity",
    );
    expect(postRaw).toBe("{}");

    // PostToolUse without a conversationId is a batch of one: settled at once, nothing left pending
    const onceRaw = await runHook(
      "post-tool-use",
      [],
      pluginCwd,
      env,
      () => {},
      JSON.stringify({ cwd: repo, toolCall: { name: "write_file", args: { Path: dupPath } } }),
      "antigravity",
    );
    expect(onceRaw).toBe("{}");
    const st = openStore(paths.dbPath);
    try {
      const n = st.db
        .prepare("SELECT COUNT(*) AS n FROM pending_files WHERE session_id LIKE 'once:%'")
        .get() as {
        n: number;
      };
      expect(n.n).toBe(0);
    } finally {
      st.close();
    }

    // Stop with continuationActive=true returns "{}" without looping
    const contRaw = await runHook(
      "stop",
      [],
      pluginCwd,
      env,
      () => {},
      JSON.stringify({ conversationId: "conv-1", cwd: repo, continuationActive: true }),
      "antigravity",
    );
    expect(contRaw).toBe("{}");

    // Stop with continuationActive=false settles the batch and returns { decision: "continue", reason }
    const stopRaw = await runHook(
      "stop",
      [],
      pluginCwd,
      env,
      () => {},
      JSON.stringify({ conversationId: "conv-1", cwd: repo, continuationActive: false }),
      "antigravity",
    );
    const stopJson = JSON.parse(stopRaw ?? "") as { decision?: string; reason?: string };
    expect(stopJson.decision).toBe("continue");
    expect(stopJson.reason).toContain("slugifyCopy");
    expect(stopJson.reason).toContain("src/slug.ts");
  });
});
