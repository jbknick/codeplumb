import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installId } from "./install.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-install-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("installId", () => {
  it("creates 16 hex in ~/.codeplumb/install-id with mode 600 and directory 700", () => {
    const id = installId({ HOME: dir });
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    const file = path.join(dir, ".codeplumb", "install-id");
    expect(fs.readFileSync(file, "utf8")).toBe(id);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it("reuses the id it made", () => {
    const env = { HOME: dir };
    expect(installId(env)).toBe(installId(env));
  });

  it("replaces a file that does not hold exactly 16 hex", () => {
    const file = path.join(dir, "id");
    for (const bad of [
      "",
      "abc",
      "0123456789ABCDEF",
      "0123456789abcdef\n",
      "0123456789abcdefff",
      "zzzzzzzzzzzzzzzz",
    ]) {
      fs.writeFileSync(file, bad, { mode: 0o644 });
      const id = installId({ CODEPLUMB_INSTALL_FILE: file });
      expect(id).toMatch(/^[0-9a-f]{16}$/);
      expect(fs.readFileSync(file, "utf8")).toBe(id);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("CODEPLUMB_INSTALL_FILE moves the file", () => {
    const file = path.join(dir, "elsewhere", "my-id");
    const id = installId({ HOME: path.join(dir, "home"), CODEPLUMB_INSTALL_FILE: file });
    expect(fs.readFileSync(file, "utf8")).toBe(id);
    expect(fs.existsSync(path.join(dir, "home"))).toBe(false);
  });
});
