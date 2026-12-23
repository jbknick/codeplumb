// The workflows under action/examples/ are the ones the docs show. No YAML parser is an approved dependency, so each
// is read as text, like action-yml.test.ts: the top-level `permissions:` block is the lines from `permissions:` up to
// the first blank line.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { landingPermissionsBlock, MODES, type Mode, PERMISSIONS, permissionsBlock } from "./permissions.js";

const actionDir = join(import.meta.dirname, "..");
const read = (...p: string[]): string => readFileSync(join(actionDir, ...p), "utf8");
const example = (mode: Mode): string => read("examples", `${mode}.yml`);

/** The top-level `permissions:` block of a workflow, with a trailing newline, as `permissionsBlock` prints it. */
function topPermissions(text: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf("permissions:");
  if (start < 0) return "";
  const block = ["permissions:"];
  for (const l of lines.slice(start + 1)) {
    if (!l.startsWith("  ")) break;
    block.push(l);
  }
  return `${block.join("\n")}\n`;
}

describe("action/examples", () => {
  it("each example's permissions block equals permissionsBlock of its mode", () => {
    for (const mode of MODES) expect(topPermissions(example(mode)), mode).toBe(permissionsBlock(mode));
  });

  it("no example asks for contents: write", () => {
    for (const mode of MODES) expect(example(mode), mode).not.toMatch(/contents:\s*write/);
  });

  it("comment.yml has no mode, check.yml and both.yml set theirs", () => {
    expect(example("comment")).not.toMatch(/^\s*mode:/m);
    expect(example("check")).toMatch(/^ {10}mode: check$/m);
    expect(example("both")).toMatch(/^ {10}mode: both$/m);
    for (const mode of MODES) {
      const text = example(mode);
      expect(text).toContain("name: codeplumb\n");
      expect(text).toContain("  codeplumb:\n    runs-on: ubuntu-latest\n");
      expect(text).toContain("      - uses: jbknick/codeplumb-action@v1\n");
      expect(text).toContain(
        "          fetch-depth: 0\n          ref: ${{ github.event.pull_request.head.sha }}\n",
      );
      expect(text.split("\n")[0]).toBe(
        "# For jbknick/codeplumb-action@v1 from GitHub Marketplace. From jbknick/codeplumb directly, use jbknick/codeplumb/action@v<version> with version and sha256.",
      );
    }
    expect(example("check").split("\n")[1]).toBe(
      "# Least privilege: no write access to pull requests; results show as the CodePlumb check run.",
    );
  });

  it("every example re-runs on pull_request_review submitted and dismissed", () => {
    for (const mode of MODES) {
      const text = example(mode);
      expect(text, mode).toContain(
        "on:\n  pull_request:\n  pull_request_review:\n    types: [submitted, dismissed]\n",
      );
    }
  });

  it("team.yml keeps comment.yml's first line, name, job and runner, and its permissions", () => {
    const text = read("examples", "team.yml");
    expect(text.split("\n")[0]).toBe(example("comment").split("\n")[0]);
    expect(text).toContain("name: codeplumb\n");
    expect(text).toContain("  codeplumb:\n    runs-on: ubuntu-latest\n");
    expect(topPermissions(text)).toBe(permissionsBlock("comment"));
    expect(text).not.toMatch(/contents:\s*write/);
    expect(text).not.toMatch(/^\s*mode:/m);
  });

  it("team.yml runs on a push to main, on pull requests including closed, and on reviews", () => {
    expect(read("examples", "team.yml")).toContain(
      "on:\n  push:\n    branches: [main] # change main if your default branch has another name\n  pull_request:\n    types: [opened, synchronize, reopened, closed]\n  pull_request_review:\n    types: [submitted, dismissed]\n\npermissions:\n",
    );
  });

  it("team.yml checks out the pull request head or the pushed commit, and passes the three team secrets", () => {
    const secret = (name: string): string => `\${{ secrets.${name} }}`;
    const head = `\${{ github.event.pull_request.head.sha || github.sha }}`;
    expect(read("examples", "team.yml")).toContain(
      [
        "      - uses: actions/checkout@v7",
        "        with:",
        "          fetch-depth: 0",
        `          ref: ${head}`,
        "      - uses: jbknick/codeplumb-action@v1",
        "        with:",
        `          team-server: ${secret("CODEPLUMB_SERVER")}`,
        `          team-org: ${secret("CODEPLUMB_ORG")}`,
        `          team-token: ${secret("CODEPLUMB_TOKEN")}`,
        "",
      ].join("\n"),
    );
  });

  it("landing-order.yml is team.yml, with two more pull request types, plus the landing order job", () => {
    const text = read("examples", "landing-order.yml");
    const team = read("examples", "team.yml").replace(
      "reopened, closed]",
      "reopened, closed, ready_for_review, converted_to_draft]",
    );
    expect(text.startsWith(team)).toBe(true);
    // only a run that can write enters the concurrency group
    expect(text).toContain(
      "    if: ${{ always() && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]' }}\n",
    );
    expect(text).toContain("    timeout-minutes: 10\n");
    const job = text.slice(team.length);
    const permissions = landingPermissionsBlock().replace(/^(?=.)/gm, "    ");
    expect(job).toContain(`  landing-order:\n    needs: codeplumb\n`);
    expect(job).toContain(`${permissions}    steps:\n`);
    expect(job).toContain("      group: codeplumb-landing-order\n      cancel-in-progress: false\n");
    expect(job).toContain("          landing-order: block\n");
    // no other job asks for checks: write
    expect(team).not.toContain("checks:");
    // the README shows the same job
    expect(read("README.md")).toContain(job.slice(job.indexOf("  landing-order:\n")));
  });

  it("the team server block of README.md equals team.yml", () => {
    const section = read("README.md").split("\n## Uploading to a team server\n")[1]?.split("\n## ")[0];
    const m = /\n```yaml\n([\s\S]*?\n)```\n/.exec(section ?? "");
    expect(m?.[1]).toBe(read("examples", "team.yml"));
  });

  it("the Quick start block of MARKETPLACE.md equals comment.yml", () => {
    const text = read("MARKETPLACE.md");
    const m =
      /^## Quick start\n\nAdd `.github\/workflows\/codeplumb.yml` to your repository:\n\n```yaml\n([\s\S]*?)\n```\n/m.exec(
        text,
      );
    expect(m?.[1]).toBeDefined();
    const withoutFirstLine = example("comment").split("\n").slice(1).join("\n").trimEnd();
    expect(m?.[1]).toBe(withoutFirstLine);
  });

  it("the Modes table of MARKETPLACE.md lists PERMISSIONS for each mode with comment marked default, it holds the least-privilege sentence, and MARKETPLACE.md has only absolute links and no Version heading", () => {
    const text = read("MARKETPLACE.md");
    const sections = [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    expect(sections).toEqual([
      "Why you might want it",
      "What it looks like",
      "Quick start",
      "What happens in the job",
      "Make a rule block the merge",
      "Modes",
      "Show findings in GitHub code scanning",
      "Security and privacy",
      "Free to use",
      "More about CodePlumb",
      "Inputs",
      "Pinning",
    ]);
    const rows = text.split("\n").filter((l) => /^\| `(comment|check|both)`/.test(l));
    expect(rows).toHaveLength(3);
    MODES.forEach((mode, i) => {
      const cells = (rows[i] as string).split("|").map((c) => c.trim());
      // | mode | what you get | contents | checks | pull-requests |
      expect(cells[1]).toBe(mode === "comment" ? "`comment` (default)" : `\`${mode}\``);
      expect(cells.slice(3, 6)).toEqual([
        PERMISSIONS[mode].contents ?? "none",
        PERMISSIONS[mode].checks ?? "none",
        PERMISSIONS[mode]["pull-requests"] ?? "none",
      ]);
    });
    expect(text).toContain(
      "The gate runs in every mode; the mode only picks where results show. The default comment mode needs pull-requests: write. mode: check is the least-privilege setup: contents: read, checks: write, pull-requests: read.",
    );
    for (const m of text.matchAll(/\]\(\s*<?([^)\s>]+)/g)) {
      const target = m[1] as string;
      expect(target.startsWith("https://") || target.startsWith("#"), target).toBe(true);
    }
    expect(text).not.toMatch(/^#+ Version/m);
    expect(text).not.toMatch(/^\s*contents:\s*write\s*$/m);
  });

  it("the code scanning section of MARKETPLACE.md names every SARIF rule id and the flags and permission its workflow uses", () => {
    const text = read("MARKETPLACE.md");
    const section = text.slice(
      text.indexOf("## Show findings in GitHub code scanning"),
      text.indexOf("## Security and privacy"),
    );
    expect(section).not.toBe("");
    // The ids of `SARIF_RULES`, read from its source: the action project cannot import the CLI's files.
    const source = readFileSync(join(actionDir, "..", "packages", "cli", "src", "check", "sarif.ts"), "utf8");
    const ids = [...source.matchAll(/\bid: "(codeplumb\/[a-z-]+)"/g)].map((m) => m[1] as string);
    expect(ids).toHaveLength(7);
    for (const id of ids) expect(section, id).toContain(`\`${id}\``);
    for (const needle of [
      "--sarif",
      "--output",
      "--base",
      "security-events: write",
      "github/codeql-action/upload-sarif@v4",
      "push:",
    ])
      expect(section, needle).toContain(needle);
    expect(section).not.toContain("upload-sarif@v3");
  });
});
