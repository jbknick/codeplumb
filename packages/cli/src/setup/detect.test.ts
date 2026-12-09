import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectAll } from "./detect.js";
import { tempCtx } from "./harness.testkit.js";
import { runSetup } from "./index.js";

let done: (() => void) | undefined;
afterEach(() => done?.());

describe("detect", () => {
  it("finds a harness by config dir or binary on PATH", () => {
    const t = tempCtx();
    done = t.done;
    expect(detectAll(t.ctx)).toEqual([]);
    fs.mkdirSync(path.join(t.home, ".codex"));
    const bin = path.join(t.cwd, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "grok"), "#!/bin/sh\n", { mode: 0o755 });
    expect(detectAll({ ...t.ctx, env: { PATH: bin } })).toEqual(["codex", "grok"]);
  });

  it("finds OpenCode and Copilot CLI by config dir", () => {
    const t = tempCtx();
    done = t.done;
    fs.mkdirSync(path.join(t.home, ".config", "opencode"), { recursive: true });
    fs.mkdirSync(path.join(t.home, ".copilot"));
    expect(detectAll(t.ctx)).toEqual(["opencode", "copilot"]);
  });

  it("claude and antigravity print the install line and write nothing", () => {
    const t = tempCtx();
    done = t.done;
    const lines = runSetup(t.ctx, { harnesses: ["claude", "antigravity"], cliPath: "/x/cli.js" });
    expect(lines.join("\n")).toContain("/plugin install codeplumb@codeplumb");
    expect(lines.join("\n")).toContain("plugins.json");
    expect(fs.readdirSync(t.home)).toEqual([]);
    fs.mkdirSync(path.join(t.home, ".claude", "plugins"), { recursive: true });
    fs.writeFileSync(
      path.join(t.home, ".claude", "plugins", "installed_plugins.json"),
      '{"codeplumb@codeplumb":[]}',
    );
    expect(runSetup(t.ctx, { harnesses: ["claude"], cliPath: "/x/cli.js" }).join("\n")).toContain(
      "nothing to write",
    );
  });

  it("with no harness detected says so", () => {
    const t = tempCtx();
    done = t.done;
    expect(runSetup(t.ctx, { cliPath: "/x/cli.js" })[0]).toContain("No supported harness");
  });
});
