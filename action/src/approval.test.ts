import { afterEach, describe, expect, it } from "vitest";
import {
  type ApprovalContext,
  approvalFindings,
  approvalLine,
  computeApproval,
  evaluateApproval,
  type Review,
} from "./approval.js";
import { parseCodeowners } from "./codeowners.js";
import type { Exec } from "./run.js";
import { type FakeGithub, startFakeGithub } from "./testkit.js";

const HEAD = "b".repeat(40);
const OLD = "a".repeat(40);
const FILES = [".codeplumb/waivers.json"];
const rules = (text: string) => parseCodeowners(text).rules;
const review = (login: string | null, state: string, commit = HEAD): Review => ({
  user: login === null ? null : { login },
  state,
  commit_id: commit,
});
const evaluate = (text: string, reviews: Review[], over: { files?: string[]; author?: string } = {}) =>
  evaluateApproval({
    files: over.files ?? FILES,
    rules: rules(text),
    reviews,
    headSha: HEAD,
    author: over.author ?? "sam",
  });
const LEAD = "/.codeplumb/ @lead-ana\n";

describe("evaluateApproval", () => {
  it("needs nothing when no file under .codeplumb/ changed", () => {
    expect(evaluate(LEAD, [], { files: [] }).status).toBe("not-needed");
  });

  it("is approved by an owner's approval on the head", () => {
    const r = evaluate(LEAD, [review("lead-ana", "APPROVED")]);
    expect(r).toMatchObject({ status: "approved", approvedBy: ["@lead-ana"] });
  });

  it("does not count an approval on an old commit", () => {
    const r = evaluate(LEAD, [review("lead-ana", "APPROVED", OLD)]);
    expect(r).toMatchObject({ status: "missing", owners: ["@lead-ana"] });
  });

  it("does not count an approval followed by changes requested", () => {
    expect(
      evaluate(LEAD, [review("lead-ana", "APPROVED"), review("lead-ana", "CHANGES_REQUESTED")]).status,
    ).toBe("missing");
  });

  it("counts an approval that follows changes requested", () => {
    expect(
      evaluate(LEAD, [review("lead-ana", "CHANGES_REQUESTED"), review("lead-ana", "APPROVED")]).status,
    ).toBe("approved");
  });

  it("keeps an approval when a later review only comments, or is pending", () => {
    const r = evaluate(LEAD, [
      review("lead-ana", "APPROVED"),
      review("lead-ana", "COMMENTED"),
      review("lead-ana", "PENDING"),
    ]);
    expect(r.status).toBe("approved");
  });

  it("does not count an approval that was dismissed", () => {
    expect(evaluate(LEAD, [review("lead-ana", "APPROVED"), review("lead-ana", "DISMISSED")]).status).toBe(
      "missing",
    );
  });

  it("never counts the author, even an owner author, and ignores a review with no user", () => {
    const r = evaluate(LEAD, [review("lead-ana", "APPROVED"), review(null, "APPROVED")], {
      author: "Lead-Ana",
    });
    expect(r.status).toBe("missing");
  });

  it("compares logins without regard to case", () => {
    expect(evaluate("/.codeplumb/ @Lead-Ana\n", [review("LEAD-ana", "APPROVED")]).status).toBe("approved");
  });

  it("needs an owner of each file when the owners differ", () => {
    const text = "/.codeplumb/ @lead-ana\n/.codeplumb/waivers.json @lead-bo\n";
    const files = [".codeplumb/rules.json", ".codeplumb/waivers.json"];
    const one = evaluate(text, [review("lead-ana", "APPROVED")], { files });
    expect(one).toMatchObject({ status: "missing", owners: ["@lead-bo"] });
    const both = evaluate(text, [review("lead-ana", "APPROVED"), review("lead-bo", "APPROVED")], { files });
    expect(both).toMatchObject({ status: "approved", approvedBy: ["@lead-ana", "@lead-bo"] });
  });

  it("calls a team owner unverifiable, whoever approved", () => {
    const r = evaluate("/.codeplumb/ @acme/leads\n", [review("lee", "APPROVED")]);
    expect(r).toMatchObject({ status: "unverifiable", owners: ["@acme/leads"] });
  });

  it("reports a file with no owner", () => {
    const r = evaluate("/src/ @dev\n", [review("lee", "APPROVED")]);
    expect(r).toMatchObject({ status: "no-owner", noOwnerPath: ".codeplumb/waivers.json" });
  });

  it("reports no CODEOWNERS file at all, whoever approved", () => {
    const r = evaluateApproval({
      files: FILES,
      rules: [],
      codeownersFound: false,
      reviews: [review("lead-ana", "APPROVED")],
      headSha: HEAD,
      author: "sam",
    });
    expect(r).toMatchObject({ status: "no-codeowners", files: FILES });
  });

  it("keeps no-owner for a CODEOWNERS file that has no owner for the path", () => {
    expect(evaluate("# nothing\n", []).status).toBe("no-owner");
  });

  it("needs nothing without a CODEOWNERS file when no file under .codeplumb/ changed", () => {
    const r = evaluateApproval({
      files: [],
      rules: [],
      codeownersFound: false,
      reviews: [],
      headSha: HEAD,
      author: "sam",
    });
    expect(r.status).toBe("not-needed");
  });

  it("lets missing win over unverifiable", () => {
    const text = "/.codeplumb/rules.json @acme/leads\n/.codeplumb/waivers.json @lead-ana\n";
    const files = [".codeplumb/rules.json", ".codeplumb/waivers.json"];
    expect(evaluate(text, [], { files }).status).toBe("missing");
  });
});

describe("computeApproval", () => {
  let github: FakeGithub | undefined;
  afterEach(async () => {
    await github?.close();
    github = undefined;
  });

  /** A `git` that knows the files of the base commit; the head is never asked for a file. */
  function gitWith(
    baseFiles: Record<string, string>,
    over: { lsTreeFails?: boolean } = {},
  ): Exec & { shown: string[] } {
    const shown: string[] = [];
    const exec: Exec = async (_file, args) => {
      if (args[0] === "diff") return { code: 0, stdout: ".codeplumb/waivers.json\0", stderr: "" };
      if (args[0] === "ls-tree") {
        if (over.lsTreeFails) return { code: 128, stdout: "", stderr: "fatal: unable to read tree" };
        // a pathspec is only root-relative with --full-tree; without it a non-root cwd would see nothing
        if (!args.includes("--full-tree")) return { code: 0, stdout: "", stderr: "" };
        const path = args[args.length - 1] ?? "";
        return {
          code: 0,
          stdout: args.includes(OLD) && baseFiles[path] !== undefined ? `${path}\0` : "",
          stderr: "",
        };
      }
      shown.push(args[1] ?? "");
      const [ref, ...rest] = (args[1] ?? "").split(":");
      const text = ref === OLD ? baseFiles[rest.join(":")] : undefined;
      return text === undefined
        ? { code: 128, stdout: "", stderr: "fatal" }
        : { code: 0, stdout: text, stderr: "" };
    };
    return Object.assign(exec, { shown });
  }

  async function run(
    exec: Exec,
    fake: Parameters<typeof startFakeGithub>[0],
    over: Partial<ApprovalContext> = {},
  ) {
    github = await startFakeGithub({ token: "tok", ...fake });
    const env = { CODEPLUMB_TOKEN: "tok", GITHUB_API_URL: github.url, GITHUB_REPOSITORY: "octo/repo" };
    return computeApproval(env, 7, {
      exec,
      cwd: ".",
      gitEnv: {},
      base: OLD,
      head: HEAD,
      headSha: HEAD,
      author: "sam",
      sleep: async () => undefined,
      ...over,
    });
  }

  it("reads CODEOWNERS from the base commit, even when the head makes the author an owner", async () => {
    const exec = gitWith({ ".github/CODEOWNERS": LEAD });
    const out = await run(exec, {
      reviews: [{ user: { login: "sam" }, state: "APPROVED", commit_id: HEAD }],
    });
    expect(out.result).toMatchObject({ status: "missing", owners: ["@lead-ana"] });
    expect(exec.shown.every((s) => s.startsWith(`${OLD}:`))).toBe(true);
  });

  it("prefers .github/CODEOWNERS to CODEOWNERS", async () => {
    const exec = gitWith({ ".github/CODEOWNERS": LEAD, CODEOWNERS: "/.codeplumb/ @other\n" });
    const out = await run(exec, {
      reviews: [{ user: { login: "lead-ana" }, state: "APPROVED", commit_id: HEAD }],
    });
    expect(out.result.status).toBe("approved");
    expect(exec.shown).toContain(`${OLD}:.github/CODEOWNERS`);
    expect(exec.shown).not.toContain(`${OLD}:CODEOWNERS`);
  });

  it("follows the pages of reviews", async () => {
    const exec = gitWith({ CODEOWNERS: LEAD });
    const noise = Array.from({ length: 4 }, (_, i) => ({
      user: { login: `r${i}` },
      state: "COMMENTED",
      commit_id: HEAD,
    }));
    const out = await run(exec, {
      pageSize: 2,
      reviews: [...noise, { user: { login: "lead-ana" }, state: "APPROVED", commit_id: HEAD }],
    });
    expect(out.result.status).toBe("approved");
    expect(github?.calls.map((c) => `${c.method} ${c.path}`)).toEqual(
      Array(3).fill("GET /repos/octo/repo/pulls/7/reviews"),
    );
  });

  it("is no-codeowners even when the reviews are refused with 403", async () => {
    const files = { ".codeplumb/rules.json": '{"version":2,"checks":{"crossings":"block"}}' };
    const out = await run(gitWith(files), { refuseReviews: 403 });
    expect(out.result.status).toBe("no-codeowners");
    expect(out.blocks).toBe(true);
    expect(github?.calls).toHaveLength(0);
  });

  it("is no-codeowners even with no token or repository", async () => {
    const out = await computeApproval({}, 7, {
      exec: gitWith({}),
      cwd: ".",
      gitEnv: {},
      base: OLD,
      head: HEAD,
      headSha: HEAD,
      author: "sam",
    });
    expect(out.result.status).toBe("no-codeowners");
  });

  it("is unavailable, not no-codeowners, when git fails to look for CODEOWNERS", async () => {
    const out = await run(gitWith({}, { lsTreeFails: true }), {});
    expect(out.result.status).toBe("unavailable");
    expect(out.unavailableOf).toBe("codeowners");
    expect(approvalLine(out.result, HEAD, (s) => s)).toBe(
      "Approval not checked: the base CODEOWNERS file could not be read.",
    );
    expect(out.blocks).toBe(false);
  });

  it("says a CODEOWNERS file over 3 MB was not read, and still gives no-codeowners", async () => {
    const big = `${LEAD}${"# x\n".repeat(900_000)}`;
    const out = await run(gitWith({ CODEOWNERS: big }), {});
    expect(out.result).toMatchObject({ status: "no-codeowners", oversized: true });
    expect(approvalFindings(out.result, HEAD, true).map((f) => f.message)).toEqual([
      expect.stringContaining("over 3 MB and was not read"),
    ]);
  });

  it("is unavailable, with a one-line reason, when the reviews are refused with 403", async () => {
    const out = await run(gitWith({ CODEOWNERS: LEAD }), { refuseReviews: 403 });
    expect(out.result.status).toBe("unavailable");
    expect(out.result.reason).toMatch(/^HTTP 403 /);
    expect(out.result.reason?.length).toBeLessThanOrEqual(200);
    expect(out.result.reason).not.toMatch(/[\r\n]/);
  });
});
