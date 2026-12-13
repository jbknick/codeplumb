import fs from "node:fs";
import path from "node:path";
import type { CodePlumbPaths } from "@codeplumb/core";

/** One line in `<logsDir>/hooks.log`. Never throws: logging must never fail a hook. */
export function logHook(paths: Pick<CodePlumbPaths, "logsDir">, name: string, message: string): void {
  try {
    fs.mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(
      path.join(paths.logsDir, "hooks.log"),
      `${new Date().toISOString()} ${name} ${message.replace(/\n/g, " | ")}\n`,
    );
  } catch {
    // logging must never fail a hook
  }
}
