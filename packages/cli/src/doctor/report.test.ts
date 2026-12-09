import { describe, expect, it } from "vitest";
import { type CheckResult, exitCodeOf, fail, formatReport, pass, reportJson, skip, warn } from "./report.js";

const rs: CheckResult[] = [
  pass("claude", "hooks", "ok"),
  warn("antigravity", "fingerprint", "changed", "codeplumb setup --harness antigravity"),
  skip("opencode", "all", "not supported yet"),
];

describe("doctor report", () => {
  it("prints one line per harness x check with the fix", () => {
    const text = formatReport(rs);
    expect(text.trimEnd().split("\n")).toHaveLength(3);
    expect(text).toMatch(/^PASS\s+claude\s+hooks\s+ok$/m);
    expect(text).toContain(
      "WARN  antigravity  fingerprint  changed Fix: codeplumb setup --harness antigravity",
    );
  });
  it("strips control characters from config text", () => {
    expect(formatReport([pass("claude", "hooks", "a\nb\u001b[31m")])).toBe("PASS  claude  hooks  a b [31m\n");
  });
  it("exits 1 only on FAIL", () => {
    expect(exitCodeOf(rs)).toBe(0);
    expect(exitCodeOf([...rs, fail("codex", "trust", "x")])).toBe(1);
  });
  it("has a stable JSON schema", () => {
    const j = JSON.parse(reportJson([...rs, fail("codex", "trust", "x", "fix it")]));
    expect(Object.keys(j)).toEqual(["ok", "results"]);
    expect(j.ok).toBe(false);
    expect(j.results[0]).toEqual({ harness: "claude", check: "hooks", status: "PASS", detail: "ok" });
    expect(j.results[3]).toEqual({
      harness: "codex",
      check: "trust",
      status: "FAIL",
      detail: "x",
      fix: "fix it",
    });
  });
});
