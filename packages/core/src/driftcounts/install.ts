import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HEX16 = /^[0-9a-f]{16}$/;

function installFile(env: NodeJS.ProcessEnv): string {
  const override = env.CODEPLUMB_INSTALL_FILE;
  if (override !== undefined && override.trim() !== "") return override;
  return path.join(env.HOME || os.homedir(), ".codeplumb", "install-id");
}

/**
 * This machine's install id: 16 random hex characters kept in `~/.codeplumb/install-id` (mode 600, directory 700),
 * created on first use and replaced when the file does not hold exactly 16 hex characters. It is the same for every
 * repo on the machine, says nothing about the person, and is never sent in a `ci` payload. `CODEPLUMB_INSTALL_FILE`
 * moves the file (tests).
 */
export function installId(env: NodeJS.ProcessEnv = process.env): string {
  const file = installFile(env);
  try {
    const text = fs.readFileSync(file, "utf8");
    if (HEX16.test(text)) return text;
  } catch {
    // missing or unreadable: make a new one
  }
  const id = randomBytes(8).toString("hex");
  const dir = path.dirname(file);
  const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (created !== undefined) fs.chmodSync(dir, 0o700);
  fs.writeFileSync(file, id, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return id;
}
