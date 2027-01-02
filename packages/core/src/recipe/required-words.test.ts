import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { mayMatch } from "./required-words.js";

interface Rule {
  id: string;
  language?: string;
  rule: Record<string, unknown>;
  constraints?: Record<string, unknown>;
  examples: { match: string[]; noMatch: string[] };
}

const may = (rule: unknown, source: string, constraints?: unknown): boolean =>
  mayMatch({ rule, constraints }, source);

describe("mayMatch", () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "templates");
  const rules = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => (JSON.parse(readFileSync(join(dir, f), "utf8")) as { rules: Rule[] }).rules)
    .filter((r) => r.language !== "text");

  it("never rules out an example that a template says it matches", () => {
    expect(rules.length).toBeGreaterThan(20);
    for (const r of rules)
      for (const s of r.examples.match) expect([r.id, s, mayMatch(r, s)]).toEqual([r.id, s, true]);
  });

  it("needs the literal words of a pattern, not its metavariables, keywords or quoted text", () => {
    const rule = { pattern: "export const $A = new Hono($$$B).on('x', $C)" };
    expect(may(rule, "x = Hono . on")).toBe(true);
    expect(may(rule, "x = Hono?. /* a */ // b\n on")).toBe(true);
    expect(may(rule, "x = Hono(on)")).toBe(false);
    expect(may({ pattern: "$S.from($T)" }, 'import { x } from "y"')).toBe(false);
    expect(may(rule, "const a = new Honolulu().on()")).toBe(false);
    expect(may(rule, "const a = new Hono()")).toBe(false);
    expect(may({ pattern: "$S.from($T)" }, "db.select()")).toBe(false);
    expect(may({ pattern: "$D.$count($T)" }, "db.count(t)")).toBe(false);
    expect(may({ pattern: "$D.$count($T)" }, "db.$count(t)")).toBe(true);
  });

  it("needs a word of a constraint only when every match binds its metavariable", () => {
    const constraints = { M: { regex: "^(get|post)$" } };
    expect(may({ pattern: "$A.$M($P)" }, "app.put(x)", constraints)).toBe(false);
    expect(may({ pattern: "$A.$M($P)" }, "app.post(x)", constraints)).toBe(true);
    expect(may({ any: [{ pattern: "$A.$M($P)" }, { pattern: "$A.$M()" }] }, "app.put(x)", constraints)).toBe(
      false,
    );
    expect(may({ any: [{ pattern: "$A.$M($P)" }, { pattern: "$A($P)" }] }, "app.put(x)", constraints)).toBe(
      true,
    );
    // The text after an escape is a node of its own.
    expect(may({ pattern: "$M" }, String.raw`"\nget"`, constraints)).toBe(true);
  });

  it("reads all, any and relations, and adds nothing for what it does not understand", () => {
    expect(may({ any: [{ pattern: "a1($X)" }, { pattern: "b1($X)" }] }, "b1(2)")).toBe(true);
    expect(may({ any: [{ pattern: "a1($X)" }, { pattern: "b1($X)" }] }, "c1(2)")).toBe(false);
    expect(may({ any: [{ pattern: "a1($X)" }, { kind: "string" }] }, "c1(2)")).toBe(true);
    expect(may({ kind: "x", has: { pattern: "need($X)" } }, "other(1)")).toBe(false);
    expect(may({ kind: "x", not: { has: { pattern: "need($X)" } } }, "other(1)")).toBe(true);
    expect(may({ pattern: { context: "func _() { $R.Use($H) }", selector: "call_expression" } }, "")).toBe(
      true,
    );
    for (const regex of ["^a|b$", "^(a|b.)$", "(a|b)", "^(a|)$", "^(?i:a)$"])
      expect([regex, may({ kind: "x", regex }, "zzz")]).toEqual([regex, true]);
  });
});
