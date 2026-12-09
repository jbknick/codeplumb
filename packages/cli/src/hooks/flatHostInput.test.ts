import { describe, expect, it } from "vitest";
import { parsePostToolInput, parseSessionStartInput, parseStopInput } from "./postToolUse.js";

describe("Copilot CLI input", () => {
  it("parses camelCase payloads, with toolArgs as an object or a JSON string", () => {
    const edit = (toolArgs: unknown): string =>
      JSON.stringify({ sessionId: "s1", cwd: "/repo", toolName: "edit", toolArgs, toolResult: {} });
    const want = { toolName: "edit", filePath: "/repo/a.ts", cwd: "/repo", sessionId: "s1", host: "copilot" };
    expect(parsePostToolInput(edit({ path: "/repo/a.ts" }), "copilot")).toEqual(want);
    expect(parsePostToolInput(edit(JSON.stringify({ file_path: "/repo/a.ts" })), "copilot")).toEqual(want);
    expect(parsePostToolInput(edit({ command: "ls" }), "copilot")).toBeUndefined();
    expect(parsePostToolInput(edit("not json"), "copilot")).toBeUndefined();
  });

  it("skips read-only Copilot tools whose args carry a path, and lets edits and unknown names through", () => {
    const call = (toolName: string): string =>
      JSON.stringify({ sessionId: "s1", cwd: "/repo", toolName, toolArgs: { path: "/repo/a.ts" } });
    for (const name of ["view", "read", "list", "glob", "grep", "search", "View"])
      expect(parsePostToolInput(call(name), "copilot")).toBeUndefined();
    for (const name of ["edit", "create", "str_replace_editor", "mystery_tool"])
      expect(parsePostToolInput(call(name), "copilot")?.filePath).toBe("/repo/a.ts");
  });

  it("is not mistaken for Grok Build, which also sends sessionId", () => {
    const text = JSON.stringify({ sessionId: "s1", cwd: "/repo", stop_hook_active: true });
    expect(parseStopInput(text, "copilot")).toEqual({
      sessionId: "s1",
      cwd: "/repo",
      host: "copilot",
      continuationActive: true,
    });
    expect(parseStopInput(text)?.host).toBe("grok");
  });

  it("counts a Stop without the flag as a fresh turn", () => {
    expect(parseStopInput(JSON.stringify({ sessionId: "s1" }), "copilot")?.continuationActive).toBe(false);
  });

  it("reads the working directory at session start", () => {
    const text = JSON.stringify({ sessionId: "s1", timestamp: 1, cwd: "/repo", source: "new" });
    expect(parseSessionStartInput(text, "copilot")).toEqual({ cwd: "/repo", host: "copilot" });
    expect(parseSessionStartInput("nope", "copilot")).toBeUndefined();
  });
});

describe("OpenCode plugin input", () => {
  it("parses what the plugin sends", () => {
    const edit = JSON.stringify({ host: "opencode", sessionId: "s", cwd: "/r", filePath: "/r/a.ts" });
    expect(parsePostToolInput(edit, "opencode")).toEqual({
      toolName: "",
      filePath: "/r/a.ts",
      cwd: "/r",
      sessionId: "s",
      host: "opencode",
    });
    expect(
      parseStopInput(JSON.stringify({ sessionId: "s", cwd: "/r", continuationActive: true }), "opencode"),
    ).toEqual({ sessionId: "s", cwd: "/r", host: "opencode", continuationActive: true });
    expect(parseStopInput("{}", "opencode")).toBeUndefined();
    expect(parseSessionStartInput(JSON.stringify({ cwd: "relative" }), "opencode")).toEqual({
      host: "opencode",
    });
  });
});
