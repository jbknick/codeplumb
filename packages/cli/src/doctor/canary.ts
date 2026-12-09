import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canaryFile, readCanary } from "../hooks/wrapper.js";
import { findOnPath, SIGNS } from "../setup/detect.js";
import type { Ctx } from "../setup/files.js";
import type { HarnessId } from "../setup/index.js";
import { type CheckResult, fail, pass, skip } from "./report.js";

export const CANARY_TIMEOUT_MS = 90_000;
export const CANARY_PROMPT = "create file a.txt with text hi";

/** Each harness's non-interactive mode (print/exec/headless), run in a throwaway git repo. */
export const HEADLESS: Record<HarnessId, (prompt: string) => string[]> = {
  claude: (p) => ["-p", p, "--permission-mode", "acceptEdits"],
  antigravity: (p) => ["-p", p, "--mode", "accept-edits"],
  codex: (p) => ["exec", "--full-auto", p],
  grok: (p) => ["-p", p],
  opencode: (p) => ["run", p],
  copilot: (p) => ["-p", p, "--allow-all-tools"],
};

export interface LiveOptions {
  ctx: Ctx;
  timeoutMs?: number;
  nonce?: string;
}

/** Judges one run from what the hooks logged: all three hooks fired and the Stop re-prompt was honored. */
export function judge(id: string, file: string, nonce: string): CheckResult {
  const mine = readCanary(file).filter((r) => r.nonce === nonce);
  const count = (hook: string): number => mine.filter((r) => r.hook === hook).length;
  const missing = ["session-start", "post-tool-use", "stop"].filter((h) => count(h) === 0);
  if (missing.length > 0) return fail(id, "canary", `hook(s) never fired: ${missing.join(", ")}`);
  if (count("stop") < 2)
    return fail(id, "canary", "stop fired but the re-prompt was not honored (no second stop)");
  return pass(id, "canary", "session-start, post-tool-use and stop fired; the stop re-prompt was honored");
}

function runOne(id: HarnessId, bin: string, opts: LiveOptions): Promise<CheckResult> {
  const nonce = opts.nonce ?? crypto.randomBytes(8).toString("hex");
  const timeoutMs = opts.timeoutMs ?? CANARY_TIMEOUT_MS;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-canary-"));
  const repo = path.join(root, "repo");
  const logs = path.join(root, "logs");
  fs.mkdirSync(repo);
  spawnSync("git", ["init", "-q"], { cwd: repo });
  const env = { ...opts.ctx.env, HOME: opts.ctx.home, CODEPLUMB_CANARY: nonce, CODEPLUMB_CANARY_DIR: logs };
  const cleanup = (): void => fs.rmSync(root, { recursive: true, force: true });
  return new Promise((resolve) => {
    const child = spawn(bin, HEADLESS[id](CANARY_PROMPT), {
      cwd: repo,
      env,
      stdio: ["ignore", "ignore", "ignore"],
      detached: true,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid === undefined) throw new Error("no pid");
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    const finish = (r: CheckResult): void => {
      clearTimeout(timer);
      cleanup();
      resolve(r);
    };
    child.on("error", (err) => finish(fail(id, "canary", `could not start ${bin}: ${err.message}`)));
    child.on("close", () => {
      if (timedOut) return finish(fail(id, "canary", "timed out"));
      finish(judge(id, canaryFile(logs, env) as string, nonce));
    });
  });
}

/** The live canary for each harness, one after another; a harness that is not installed is a SKIP with the reason. */
export async function runLive(ids: readonly HarnessId[], opts: LiveOptions): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const id of ids) {
    const bin = SIGNS[id].bins.map((b) => findOnPath(b, opts.ctx.env)).find((p) => p !== undefined);
    out.push(
      bin
        ? await runOne(id, bin, opts)
        : skip(id, "canary", `${SIGNS[id].bins.join(" or ")} not found on PATH`),
    );
  }
  return out;
}
