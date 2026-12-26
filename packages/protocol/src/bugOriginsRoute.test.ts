import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type BugOriginReport, reportHash } from "./origin.js";
import type { BugOriginExplanation } from "./origin-explain.js";
import {
  BUG_ORIGIN_REFUSAL_CODES,
  BugOriginStoredSchema,
  BugOriginUploadSchema,
  checkBugOriginUpload,
} from "./origin-upload.js";
import { buildPath, FIELD_SINCE, PROTOCOL_VERSION, ROUTES } from "./routes.js";
import { ERROR_CODES, ErrorSchema, LIMITS } from "./schemas.js";

const DIR = join(import.meta.dirname, "../examples");
const load = (name: string) => JSON.parse(readFileSync(join(DIR, name), "utf8"));
const withExplanation = () =>
  load("bug-origin-upload.json") as { report: BugOriginReport; explanation: unknown };
const withoutExplanation = () => load("bug-origin-upload-no-explanation.json");
const clone = <T>(x: T): T => structuredClone(x);
const parse = (x: unknown) => BugOriginUploadSchema.safeParse(x);

describe("the bug-origin route", () => {
  it("is declared with its path, tokens, schemas and errors, and is the only key that moved to version 10", () => {
    expect(PROTOCOL_VERSION).toBe(10);
    expect(FIELD_SINCE.bug_origins).toBe(10);
    expect(Object.entries(FIELD_SINCE).filter(([, v]) => v === 10)).toEqual([["bug_origins", 10]]);
    const route = ROUTES.putBugOrigin;
    expect(route.method).toBe("POST");
    expect(route.auth).toEqual(["ci", "user"]);
    expect(buildPath(route, { repo: "acme/shop" })).toBe("/v1/repos/acme%2Fshop/bug-origins");
    expect(route.request).toBe(BugOriginUploadSchema);
    expect(route.response).toBe(BugOriginStoredSchema);
    expect(route.errors).toEqual(
      expect.arrayContaining(["invalid", "too_large", "fix_kind", "explanation_invalid"]),
    );
    expect(ERROR_CODES).toEqual(expect.arrayContaining(["fix_kind", "explanation_invalid"]));
    expect(ErrorSchema.safeParse({ error: "fix_kind", message: "m" }).success).toBe(true);
    expect(ErrorSchema.safeParse({ error: "explanation_invalid", message: "m" }).success).toBe(true);
  });

  it("answers { stored: true } and nothing else", () => {
    expect(BugOriginStoredSchema.safeParse({ stored: true }).success).toBe(true);
    expect(BugOriginStoredSchema.safeParse({ stored: false }).success).toBe(false);
    expect(BugOriginStoredSchema.safeParse({}).success).toBe(false);
  });

  it("caps the body at 64 KB", () => {
    expect(LIMITS.bug_origin_request_bytes).toBe(65_536);
  });
});

describe("the bug-origin upload", () => {
  it("both examples parse and pass the checks", async () => {
    for (const example of [withExplanation(), withoutExplanation()]) {
      const parsed = parse(example);
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(await checkBugOriginUpload(parsed.data)).toEqual({ ok: true });
    }
    expect(withExplanation().explanation).not.toBeNull();
    expect(withoutExplanation().explanation).toBeNull();
  });

  it("both examples are well under the cap", () => {
    for (const name of ["bug-origin-upload.json", "bug-origin-upload-no-explanation.json"]) {
      expect(readFileSync(join(DIR, name)).length).toBeLessThan(LIMITS.bug_origin_request_bytes);
    }
  });

  it("refuses an unknown key at the top and inside a part, a missing part and a missing explanation", () => {
    expect(parse({ ...withExplanation(), extra: 1 }).success).toBe(false);
    const inner = withExplanation();
    (inner.report as unknown as Record<string, unknown>).extra = 1;
    expect(parse(inner).success).toBe(false);
    const { explanation: _e, ...noKey } = withExplanation();
    expect(parse(noKey).success).toBe(false);
    const { report: _r, ...noReport } = withExplanation();
    expect(parse(noReport).success).toBe(false);
    expect(parse({ report: withExplanation().report, explanation: undefined }).success).toBe(false);
  });

  it("refuses a report or an explanation that does not parse", () => {
    const badReport = clone(withExplanation());
    badReport.report.v = 2 as never;
    expect(parse(badReport).success).toBe(false);
    const badExplanation = clone(withExplanation());
    (badExplanation.explanation as BugOriginExplanation).v = 2 as never;
    expect(parse(badExplanation).success).toBe(false);
  });
});

describe("checkBugOriginUpload", () => {
  const upload = (over: (u: ReturnType<typeof withExplanation>) => void = () => {}) => {
    const u = clone(withExplanation());
    over(u);
    const parsed = parse(u);
    if (!parsed.success) throw new Error(parsed.error.message);
    return parsed.data;
  };

  it("refuses a range report with fix_kind", async () => {
    const range = load("bug-origin-report-no-likely.json") as BugOriginReport;
    expect(range.fix.kind).toBe("range");
    const parsed = parse({ report: range, explanation: null });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(await checkBugOriginUpload(parsed.data)).toMatchObject({ ok: false, code: "fix_kind" });
  });

  it("refuses a working-tree report with fix_kind", async () => {
    const result = await checkBugOriginUpload(
      upload((u) => {
        u.report.fix = { ...u.report.fix, kind: "working", pr: null, head: null };
        u.explanation = null;
      }),
    );
    expect(result).toMatchObject({ ok: false, code: "fix_kind", explanation_errors: [] });
  });

  it("checks the fix kind before the explanation", async () => {
    const result = await checkBugOriginUpload(
      upload((u) => {
        u.report.fix = { ...u.report.fix, kind: "working", pr: null, head: null };
      }),
    );
    expect(result).toMatchObject({ ok: false, code: "fix_kind" });
  });

  it("refuses an explanation written for another report with explanation_invalid", async () => {
    const result = await checkBugOriginUpload(
      upload((u) => {
        u.report.fix.untrusted_title = "A different title";
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      code: "explanation_invalid",
      explanation_errors: ["hash_mismatch"],
    });
  });

  it("refuses a forged explanation (an unknown key) and names at most 5 error codes", async () => {
    const result = await checkBugOriginUpload(
      upload((u) => {
        const e = u.explanation as BugOriginExplanation;
        e.entries = Array.from({ length: 9 }, (_, i) => ({
          key: `pr:${900 + i}`,
          why: "Made up.",
          next_step: "Nothing.",
        }));
        e.report_hash = "0".repeat(64);
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("explanation_invalid");
    expect(result.explanation_errors.length).toBe(BUG_ORIGIN_REFUSAL_CODES);
    expect(result.explanation_errors).toContain("hash_mismatch");
    expect(result.message).toContain("hash_mismatch");
  });

  it("accepts an explanation that names a possible cause only when it checks", async () => {
    const u = upload();
    const expl = u.explanation as BugOriginExplanation;
    expect(expl.report_hash).toBe(await reportHash(u.report));
    expect(await checkBugOriginUpload(u)).toEqual({ ok: true });
  });
});
