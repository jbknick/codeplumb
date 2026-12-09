import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertTempHome } from "../hooks/testkit.js";
import type { Ctx } from "./files.js";
import { makeCtx } from "./index.js";

/** A temp HOME and project dir; the real home is never touched. */
export function tempCtx(opts: { project?: boolean } = {}): {
  ctx: Ctx;
  home: string;
  cwd: string;
  done: () => void;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-setup-"));
  const home = path.join(root, "home");
  const cwd = path.join(root, "proj");
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  assertTempHome(home);
  const env = { PATH: "", HOME: home };
  return {
    ctx: makeCtx(env, cwd, home, opts.project),
    home,
    cwd,
    done: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** Every file under `dir` as a relative path to its text (the shim is left out: uninstall keeps it). */
export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (path.relative(dir, full) !== path.join(".codeplumb", "bin", "codeplumb"))
        out[path.relative(dir, full)] = fs.readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return out;
}
