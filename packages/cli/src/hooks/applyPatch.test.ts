import { expectProportional } from "@codeplumb/core/testing/ratio";
import { describe, expect, it } from "vitest";
import { MAX_PATCH_PATHS, parsePostToolInput, patchPaths } from "./postToolUse.js";

const codex = (command: unknown, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    session_id: "s",
    cwd: "/repo",
    tool_name: "apply_patch",
    tool_input: { command },
    ...extra,
  });

describe("Codex apply_patch input", () => {
  it("reads Add, Update, Delete and Move lines from tool_input.command, relative to cwd", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: a/new.ts",
      "+x",
      "*** Update File: b.ts",
      "*** Move to: c/b2.ts",
      "*** Delete File: d.test.ts",
      "*** End Patch",
    ].join("\n");
    expect(parsePostToolInput(codex(patch), "codex")).toEqual({
      toolName: "apply_patch",
      filePath: "/repo/a/new.ts",
      filePaths: ["/repo/a/new.ts", "/repo/b.ts", "/repo/c/b2.ts", "/repo/d.test.ts"],
      moves: [["/repo/b.ts", "/repo/c/b2.ts"]],
      host: "codex",
      cwd: "/repo",
      sessionId: "s",
    });
  });

  it("accepts a shell-wrapped heredoc, CRLF and repeated paths", () => {
    const text = "apply_patch <<'EOF'\r\n*** Update File: a.ts\r\n*** Update File: a.ts\r\nEOF\r\n";
    expect(patchPaths(text, "/r")).toEqual({ paths: ["/r/a.ts"], moves: [], truncated: false });
  });

  it("pairs each Update File with the Move to line right after it, and no other", () => {
    const text = [
      "*** Update File: a.test.ts",
      "*** Move to: b.test.ts",
      "*** Add File: c.test.ts",
      "*** Move to: d.test.ts",
      "*** Update File: e.ts",
      "*** Update File: f.ts",
      "*** Move to: ../x.ts",
    ].join("\n");
    expect(patchPaths(text, "/r").moves).toEqual([["/r/a.test.ts", "/r/b.test.ts"]]);
  });

  it("rejects .., NUL and dash-leading segments", () => {
    const text = [
      "*** Update File: ../x.ts",
      "*** Update File: a/../../x.ts",
      "*** Update File: a\0b.ts",
      "*** Update File: -rf/x.ts",
      "*** Update File: a/-b/x.ts",
      "*** Update File: ok.ts",
    ].join("\n");
    expect(patchPaths(text, "/r").paths).toEqual(["/r/ok.ts"]);
  });

  it("gives nothing for other hosts, other tools and garbage", () => {
    expect(parsePostToolInput(codex("*** Add File: a.ts"))).toBeUndefined();
    expect(parsePostToolInput(codex("*** Add File: a.ts"), "claude")).toBeUndefined();
    expect(parsePostToolInput(codex("garbage"), "codex")).toBeUndefined();
    expect(parsePostToolInput(codex(""), "codex")).toBeUndefined();
    expect(parsePostToolInput(codex(42), "codex")).toBeUndefined();
    expect(parsePostToolInput(codex("*** Add File: a.ts", { tool_name: "shell" }), "codex")).toBeUndefined();
  });

  it("caps paths at 500 and costs time proportional to the size of huge or garbled patches", {
    timeout: 120_000,
    retry: 2,
  }, () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `*** Add File: f${i}.ts`).join("\n");
    const huge = (bytes: number) => "*** Update File: ".padEnd(bytes, "a");
    const garbled = (n: number) => "\n".repeat(n) + "*** Add File:".repeat(n);
    const r = patchPaths(many(10_000), "/r");
    expect(r.paths).toHaveLength(MAX_PATCH_PATHS);
    expect(r.truncated).toBe(true);
    expect(patchPaths(huge(1024 * 1024 + 1)).truncated).toBe(true);
    const nearMax = `${"x".repeat(1024 * 1024 - 20)}\n*** Add File: z.ts`;
    expect(patchPaths(nearMax).paths).toEqual(["z.ts"]);
    expect(patchPaths(garbled(10_000)).paths).toEqual([]);
    expect(() => parsePostToolInput("{not json", "codex")).not.toThrow();
    // Each shape of input costs no more than a linear path would over an eighth of it.
    expectProportional(
      () => patchPaths(many(1_250), "/r"),
      () => patchPaths(many(10_000), "/r"),
      8,
    );
    expectProportional(
      () => patchPaths(huge(128 * 1024)),
      () => patchPaths(huge(1024 * 1024 + 1)),
      8,
    );
    expectProportional(
      () => patchPaths(nearMax.slice(0, Math.floor(nearMax.length / 8))),
      () => patchPaths(nearMax),
      8,
    );
    expectProportional(
      () => patchPaths(garbled(1_250)),
      () => patchPaths(garbled(10_000)),
      8,
    );
  });
});
