import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@codeplumb/core", async (orig) => {
  const actual = await orig<typeof import("@codeplumb/core")>();
  return { ...actual, resolvePaths: vi.fn(actual.resolvePaths) };
});
vi.mock("./postToolUse.js", async (orig) => {
  const actual = await orig<typeof import("./postToolUse.js")>();
  return { ...actual, parseStopInput: vi.fn(actual.parseStopInput) };
});

import { resolvePaths } from "@codeplumb/core";
import { parseStopInput } from "./postToolUse.js";
import { assertTempHome } from "./testkit.js";
import { runWrapped } from "./wrapper.js";

describe("Stop hook resolves once", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-stop-once-"));
    assertTempHome(dir);
    vi.mocked(resolvePaths).mockClear();
    vi.mocked(parseStopInput).mockClear();
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("calls resolvePaths and parseStopInput once per Stop", async () => {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const env = { ...process.env, HOME: dir, CODEPLUMB_WORKER: "" };
    await runWrapped({
      name: "stop",
      args: [],
      cwd: repo,
      env,
      stdin: JSON.stringify({ session_id: "s", cwd: repo }),
    });
    expect(vi.mocked(parseStopInput)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(resolvePaths)).toHaveBeenCalledTimes(1);
  });
});
