import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodePlumbPaths } from "../paths/index.js";
import { loadConfig, saveProjectConfig } from "./index.js";
import { resolveTeamSettings, teamCountsOn } from "./team.js";

let tmp: string;
let p: CodePlumbPaths;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-team-counts-"));
  p = {
    root: tmp,
    configPath: path.join(tmp, "data", "config.json"),
    globalConfigPath: path.join(tmp, "global.json"),
  } as CodePlumbPaths;
  fs.mkdirSync(path.join(tmp, "data"));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const team = { server: "https://codeplumb.example.com", org: "acme" };

describe("team.counts", () => {
  it("is false by default, with or without a team block", () => {
    expect(teamCountsOn(loadConfig(p))).toBe(false);
    fs.writeFileSync(p.configPath, JSON.stringify({ team }));
    const config = loadConfig(p);
    expect(config.team?.counts).toBe(false);
    expect(teamCountsOn(config)).toBe(false);
  });

  it("is set by writing it into the config of this machine, with a team block", () => {
    fs.writeFileSync(p.configPath, JSON.stringify({ team }));
    saveProjectConfig(p, { team: { counts: true } });
    expect(teamCountsOn(loadConfig(p))).toBe(true);
    expect(JSON.parse(fs.readFileSync(p.configPath, "utf8"))).toEqual({ team: { ...team, counts: true } });
  });

  it("is refused with no team block", () => {
    expect(() => saveProjectConfig(p, { team: { counts: true } })).toThrow();
    expect(fs.existsSync(p.configPath)).toBe(false);
  });

  it("an environment variable named CODEPLUMB_COUNTS changes nothing", () => {
    fs.writeFileSync(p.configPath, JSON.stringify({ team }));
    const before = loadConfig(p);
    for (const value of ["1", "true", "on"]) {
      const env = { CODEPLUMB_COUNTS: value };
      expect(resolveTeamSettings(before, env)).toEqual(resolveTeamSettings(before, {}));
      expect(teamCountsOn(before)).toBe(false);
    }
    expect(process.env.CODEPLUMB_COUNTS).toBeUndefined();
  });
});
