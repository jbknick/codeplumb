import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const LAUNCHER = fileURLToPath(new URL("../../../plugin/bin/codeplumb", import.meta.url));
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setupInstall() {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "codeplumb-launcher-")));
  dirs.push(tmp);
  const pkgRoot = join(tmp, "node_modules", "codeplumb");
  const binDir = join(tmp, "node_modules", ".bin");
  mkdirSync(join(pkgRoot, "bin"), { recursive: true });
  mkdirSync(join(pkgRoot, "dist"), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const installedLauncher = join(pkgRoot, "bin", "codeplumb");
  copyFileSync(LAUNCHER, installedLauncher);
  chmodSync(installedLauncher, 0o755);

  writeFileSync(
    join(pkgRoot, "dist", "bootstrap.js"),
    "console.log(JSON.stringify({ root: process.env.CLAUDE_PLUGIN_ROOT, args: process.argv.slice(2) }));\n",
  );
  return { tmp, pkgRoot, binDir, installedLauncher };
}

function runLauncher(binPath: string, args: string[]) {
  const env = { ...process.env };
  delete env.CLAUDE_PLUGIN_ROOT;
  return spawnSync(binPath, args, { encoding: "utf8", env });
}

describe("plugin/bin/codeplumb launcher", () => {
  it("resolves CLAUDE_PLUGIN_ROOT when run directly", () => {
    const { pkgRoot, installedLauncher } = setupInstall();
    const res = runLauncher(installedLauncher, ["--version"]);
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ root: pkgRoot, args: ["--version"] });
  });

  it("follows a relative symlink like node_modules/.bin/codeplumb", () => {
    const { pkgRoot, binDir } = setupInstall();
    const link = join(binDir, "codeplumb");
    symlinkSync("../codeplumb/bin/codeplumb", link);
    const res = runLauncher(link, ["--version"]);
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ root: pkgRoot, args: ["--version"] });
  });

  it("follows chained symlinks to the real package root", () => {
    const { tmp, pkgRoot, binDir } = setupInstall();
    const midLink = join(binDir, "codeplumb-mid");
    symlinkSync("../codeplumb/bin/codeplumb", midLink);
    const topDir = join(tmp, "global", "bin");
    mkdirSync(topDir, { recursive: true });
    const topLink = join(topDir, "codeplumb");
    symlinkSync(midLink, topLink);
    const res = runLauncher(topLink, ["status", "--json"]);
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ root: pkgRoot, args: ["status", "--json"] });
  });

  it("preserves an explicit CLAUDE_PLUGIN_ROOT", () => {
    const { binDir } = setupInstall();
    const link = join(binDir, "codeplumb");
    symlinkSync("../codeplumb/bin/codeplumb", link);
    const res = spawnSync(link, ["--version"], {
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: "/custom/root" },
    });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ root: "/custom/root", args: ["--version"] });
  });
});
