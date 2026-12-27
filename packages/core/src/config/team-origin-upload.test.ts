import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodePlumbPaths } from "../paths/index.js";
import { loadConfig, saveProjectConfig } from "./index.js";
import { teamOriginUploadOn } from "./team.js";

let tmp: string;
let p: CodePlumbPaths;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-team-origin-upload-"));
  p = {
    root: tmp,
    configPath: path.join(tmp, "data", "config.json"),
    globalConfigPath: path.join(tmp, "global.json"),
  } as CodePlumbPaths;
  fs.mkdirSync(path.join(tmp, "data"));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const team = { server: "https://codeplumb.example.com", org: "acme" };

describe("team.originUpload", () => {
  it("is true by default, with or without a team block", () => {
    expect(teamOriginUploadOn(loadConfig(p))).toBe(true);
    fs.writeFileSync(p.configPath, JSON.stringify({ team }));
    expect(loadConfig(p).team?.originUpload).toBe(true);
    expect(teamOriginUploadOn(loadConfig(p))).toBe(true);
  });

  it("is turned off in the config of this machine, with a team block", () => {
    fs.writeFileSync(p.configPath, JSON.stringify({ team }));
    saveProjectConfig(p, { team: { originUpload: false } });
    expect(teamOriginUploadOn(loadConfig(p))).toBe(false);
  });

  it("is refused with no team block", () => {
    expect(() => saveProjectConfig(p, { team: { originUpload: false } })).toThrow();
    expect(fs.existsSync(p.configPath)).toBe(false);
  });
});
