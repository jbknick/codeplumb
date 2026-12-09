import { describe, expect, it } from "vitest";
import { parsePostToolInput, parseSessionStartInput, parseStopInput } from "./postToolUse.js";

describe("Grok Build input", () => {
  it("parses the Terminal UI camelCase shape", () => {
    const text = JSON.stringify({
      hookEventName: "PostToolUse",
      sessionId: "s1",
      cwd: "/repo",
      workspaceRoot: "/repo",
      toolName: "Edit",
      toolInput: { file_path: "/repo/a.ts" },
    });
    expect(parsePostToolInput(text)).toEqual({
      toolName: "Edit",
      filePath: "/repo/a.ts",
      cwd: "/repo",
      sessionId: "s1",
      host: "grok",
    });
    expect(parseStopInput(text)).toEqual({
      sessionId: "s1",
      cwd: "/repo",
      host: "grok",
      continuationActive: false,
    });
    expect(parseSessionStartInput(text)).toEqual({ cwd: "/repo", host: "grok" });
  });

  it("parses the Agents Window shape and counts follow-ups", () => {
    const edit = JSON.stringify({
      conversation_id: "c1",
      hook_event_name: "postToolUse",
      tool_name: "Write",
      tool_input: { path: "/r/b.ts" },
      cwd: "/r",
    });
    expect(parsePostToolInput(edit)).toMatchObject({ filePath: "/r/b.ts", sessionId: "c1", host: "grok" });
    const stop = (n: number): string =>
      JSON.stringify({ conversation_id: "c1", status: "completed", loop_count: n, workspace_roots: ["/r"] });
    expect(parseStopInput(stop(0))).toMatchObject({ sessionId: "c1", continuationActive: false, cwd: "/r" });
    expect(parseStopInput(stop(1))?.continuationActive).toBe(true);
  });

  it("leaves Claude Code and Codex snake_case input alone", () => {
    const text = JSON.stringify({
      session_id: "s",
      cwd: "/r",
      tool_name: "Edit",
      tool_input: { file_path: "/r/a.ts" },
    });
    expect(parsePostToolInput(text)?.host).toBeUndefined();
    expect(parseStopInput(JSON.stringify({ session_id: "s", stop_hook_active: true }))).toEqual({
      sessionId: "s",
      continuationActive: true,
    });
  });
});
