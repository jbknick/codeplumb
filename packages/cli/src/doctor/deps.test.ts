import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolvePaths } from "@codeplumb/core";
import { afterEach, describe, expect, it } from "vitest";
import { depChecks, neededLanguages, resolveIndexer } from "./deps.js";
import { type Temp, tempDoctor, writeExec } from "./fixtures.testkit.js";

describe("doctor --deps checks", () => {
  let t: Temp | undefined;
  afterEach(() => t?.done());

  const env = (bins: string[], extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
    t = tempDoctor(bins);
    return { ...t.ctx.env, PATH: t.bin, ...extra };
  };

  it("WARNs with the pinned scip-go install when the binary is missing", () => {
    const rows = depChecks(["go"], env(["go"]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      harness: "precise",
      check: "go",
      status: "WARN",
      install: {
        command: ["go", "install", "github.com/scip-code/scip-go/cmd/scip-go@v0.2.10"],
        source: "proxy.golang.org",
        url: "https://github.com/sourcegraph/scip-go",
        needs: ["go"],
      },
    });
  });

  it("PASSes when the binary is on PATH or CODEPLUMB_SCIP_GO is an executable", () => {
    expect(depChecks(["go"], env(["scip-go"]))[0]?.status).toBe("PASS");
    const e = env([]);
    const custom = path.join(path.dirname((t as Temp).home), "elsewhere", "my-scip-go");
    writeExec(custom, "#!/bin/sh\nexit 0\n");
    expect(depChecks(["go"], { ...e, CODEPLUMB_SCIP_GO: custom })[0]?.status).toBe("PASS");
    expect(depChecks(["go"], { ...e, CODEPLUMB_SCIP_GO: `${custom}-nope` })[0]?.status).toBe("WARN");
  });

  it("resolves a bare CODEPLUMB_SCIP name on PATH", () => {
    expect(resolveIndexer("go", env(["other-go"], { CODEPLUMB_SCIP_GO: "other-go" }))).toBeDefined();
  });

  it("gives a missing toolchain its own WARN and drops the install", () => {
    const rows = depChecks(["go"], env([]));
    expect(rows.map((r) => [r.check, r.status, r.install === undefined])).toEqual([
      ["go", "WARN", true],
      ["go-toolchain", "WARN", true],
    ]);
  });

  it("does not ask for rustup when rust-analyzer is already on PATH", () => {
    const rows = depChecks(["rust"], env(["rust-analyzer"]));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("PASS");
  });

  it("offers the pinned command for each language and none for java", () => {
    const rows = depChecks(["ts", "python", "csharp", "rust", "java"], env(["npm", "dotnet", "rustup"]));
    const cmd = (c: string): string[] | undefined => rows.find((r) => r.check === c)?.install?.command;
    expect(cmd("ts")).toEqual(["npm", "i", "-g", "@sourcegraph/scip-typescript@0.6.2"]);
    expect(cmd("python")).toEqual(["npm", "i", "-g", "@sourcegraph/scip-python@0.6.8"]);
    expect(cmd("csharp")).toEqual(["dotnet", "tool", "install", "-g", "scip-dotnet", "--version", "0.2.16"]);
    expect(cmd("rust")).toEqual(["rustup", "component", "add", "rust-analyzer"]);
    const java = rows.find((r) => r.check === "java");
    expect(java).toMatchObject({ status: "WARN" });
    expect(java?.install).toBeUndefined();
    expect(java?.fix).toContain("https://sourcegraph.github.io/scip-java/");
    expect(java?.fix).toContain("section 11");
    for (const lang of ["ts", "python", "csharp", "rust"]) {
      expect(rows.find((r) => r.check === lang)?.install?.url).toMatch(/^https:\/\//);
    }
  });

  it("finds the languages of an unindexed repo from the files git knows", () => {
    t = tempDoctor([]);
    const root = path.join(path.dirname(t.home), "repo");
    fs.mkdirSync(root);
    spawnSync("git", ["init", "-q"], { cwd: root });
    fs.writeFileSync(path.join(root, "a.go"), "package a\n");
    fs.writeFileSync(path.join(root, "b.ts"), "export const b = 1;\n");
    fs.writeFileSync(path.join(root, "c.clj"), "(ns c)\n");
    const paths = resolvePaths(root, { ...process.env, HOME: t.home });
    expect(neededLanguages(paths)).toEqual(["ts", "go"]);
    expect(fs.existsSync(paths.dbPath)).toBe(false);
  });
});
