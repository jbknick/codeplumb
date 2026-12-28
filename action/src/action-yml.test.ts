// The shape of action/action.yml that the upload step depends on. No YAML parser is an approved dependency, so the
// file is read as text: a step starts at a line `    - name:` and its environment is the `      env:` block.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** A workflow expression, built here so the lint rule on template placeholders in plain strings stays quiet. */
const expr = (inner: string): string => `\${{ ${inner} }}`;

const yml = readFileSync(join(import.meta.dirname, "../action.yml"), "utf8");

interface Step {
  name: string;
  id: string;
  if: string;
  env: Map<string, string>;
  run: string;
}

function steps(text: string = yml): Step[] {
  const body = text.slice(text.indexOf("\n  steps:\n") + "\n  steps:\n".length);
  const out: Step[] = [];
  for (const chunk of body.split(/\n(?= {4}- )/)) {
    // The first key of a step follows its dash, so it is indented like the others once the dash is a space.
    const lines = chunk.replace(/^ {4}- /, "      ").split("\n");
    const field = (key: string): string => {
      const prefix = `      ${key}: `;
      return lines.find((l) => l.startsWith(prefix))?.slice(prefix.length) ?? "";
    };
    const env = new Map<string, string>();
    const at = lines.indexOf("      env:");
    if (at !== -1) {
      for (const l of lines.slice(at + 1)) {
        const m = /^ {8}([A-Z0-9_]+): (.*)$/.exec(l);
        if (m) env.set(m[1] as string, m[2] as string);
        else if (!/^ {8}#|^\s*$/.test(l)) break;
      }
    }
    let run = field("run");
    if (run === "|") {
      const rest = lines.slice(lines.indexOf("      run: |") + 1);
      const end = rest.findIndex((l) => l !== "" && !l.startsWith("        "));
      run = (end === -1 ? rest : rest.slice(0, end)).map((l) => l.slice(8)).join("\n");
    }
    out.push({ name: field("name"), id: field("id"), if: field("if"), env, run });
  }
  return out;
}

/** True when a step's script starts the CodePlumb CLI or one of the scripts that start it. */
const callsCli = (s: Step): boolean =>
  /bin\/codeplumb|CODEPLUMB_BIN\b|CODEPLUMB_HOME\}?\/dist\/|^\s*codeplumb\s/m.test(s.run);

const PRECISE = expr("inputs.precise == 'on' && 'on' || 'off'");

/** The steps that start the CLI without the precise switch in their environment. */
const withoutPrecise = (all: Step[]): Step[] =>
  all.filter((s) => callsCli(s) && s.env.get("CODEPLUMB_PRECISE") !== PRECISE);

/** The `run: |` script of a step (by id), without its indentation, up to the next step. */
function scriptOf(id: string): string {
  const start = yml.indexOf(`id: ${id}\n`);
  const run = yml.indexOf("run: |\n", start);
  const rest = yml.slice(run + "run: |\n".length);
  const next = rest.search(/\n {4}(- name:|# )/);
  return (next === -1 ? rest : rest.slice(0, next))
    .split("\n")
    .map((l) => l.replace(/^ {8}/, ""))
    .join("\n");
}
const uploadScript = (): string => scriptOf("upload");

const step = (id: string): Step => {
  const s = steps().find((x) => x.id === id);
  if (!s) throw new Error(`no step ${id}`);
  return s;
};

describe("action.yml", () => {
  it("has the three team inputs, all optional with an empty default", () => {
    for (const name of ["team-server", "team-org", "team-token"]) {
      const at = yml.indexOf(`\n  ${name}:\n`);
      expect(at, name).toBeGreaterThan(-1);
      const block = yml.slice(at, yml.indexOf("\n\n", at) === -1 ? undefined : yml.indexOf("\n\n", at));
      expect(block).toContain("required: false");
      expect(block).toContain('default: ""');
    }
    expect(yml.match(/^ {2}(team-server|team-org|team-token):/gm)).toHaveLength(3);
  });

  it("has the team-hint input, on by default, and passes it to the comment step", () => {
    const at = yml.indexOf("\n  team-hint:\n");
    expect(at).toBeGreaterThan(-1);
    const block = yml.slice(at, yml.indexOf("\n\n", at));
    expect(block).toContain("required: false");
    expect(block).toContain('default: "on"');
    expect(step("comment").env.get("CODEPLUMB_TEAM_HINT")).toBe(expr("inputs.team-hint"));
  });

  it("has the origin-bug-labels input, bug by default, and passes it to the comment step", () => {
    const at = yml.indexOf("\n  origin-bug-labels:\n");
    expect(at).toBeGreaterThan(-1);
    const block = yml.slice(at, yml.indexOf("\n\n", at));
    expect(block).toContain("required: false");
    expect(block).toContain('default: "bug"');
    expect(step("comment").env.get("CODEPLUMB_ORIGIN_BUG_LABELS")).toBe(expr("inputs.origin-bug-labels"));
  });

  it("has the landing-order input, warn by default, and passes it to the comment step", () => {
    const at = yml.indexOf("\n  landing-order:\n");
    expect(at).toBeGreaterThan(-1);
    const block = yml.slice(at, yml.indexOf("\n\n", at));
    expect(block).toContain("required: false");
    expect(block).toContain('default: "warn"');
    expect(step("comment").env.get("CODEPLUMB_LANDING_ORDER")).toBe(expr("inputs.landing-order"));
  });

  it("has the precise input, off by default, and passes it to every step that runs codeplumb", () => {
    const at = yml.indexOf("\n  precise:\n");
    expect(at).toBeGreaterThan(-1);
    const block = yml.slice(at, yml.indexOf("\n  base:\n", at));
    expect(block).toContain("required: false");
    expect(block).toContain('default: "off"');
    expect(
      steps()
        .filter(callsCli)
        .map((x) => x.id),
    ).toEqual(["install", "index", "embed", "check", "comment", "upload", "landing"]);
    expect(withoutPrecise(steps())).toEqual([]);
  });

  it("finds a step that runs codeplumb without the precise switch, with or without an id", () => {
    const text = `runs:
  steps:
    - name: Set up
      uses: actions/setup-node@v7
    - name: No id
      shell: bash
      run: |
        "$CODEPLUMB_HOME/bin/codeplumb" init
    - run: codeplumb check
      shell: bash
`;
    expect(withoutPrecise(steps(text)).map((x) => x.name)).toEqual(["No id", ""]);
  });

  it("keeps the checkout's files from choosing what setup-node starts", () => {
    const setup = steps().find((x) => x.name === "Set up Node 26");
    expect(Object.fromEntries(setup?.env ?? [])).toEqual({
      YARN_IGNORE_PATH: '"1"',
      YARN_RC_FILENAME: ".git/codeplumb-no-yarnrc",
      COREPACK_ENABLE_PROJECT_SPEC: '"0"',
      COREPACK_ENV_FILE: '"0"',
    });
    expect(yml).toContain("\n        package-manager-cache: false\n");
  });

  it("warns once about a precise value that is neither off nor on", () => {
    const run = (value: string) =>
      spawnSync("bash", ["-c", scriptOf("inputs")], {
        env: { PATH: process.env.PATH ?? "", CODEPLUMB_MODE: "comment", CODEPLUMB_PRECISE_INPUT: value },
        encoding: "utf8",
      });
    for (const ok of ["off", "on", "On"]) expect(run(ok).stdout, ok).toBe("");
    const bad = run("true\n::error::x");
    expect(bad.status).toBe(0);
    expect(bad.stdout.trim().split("\n")).toEqual([
      expect.stringMatching(/^::warning title=CodePlumb::precise must be off or on, so it counts as off/),
    ]);
  });

  it("has the team-rule-uses input, off by default, and passes on or off to the upload step", () => {
    expect(yml.match(/^ {2}team-rule-uses:/gm)).toHaveLength(1);
    const at = yml.indexOf("\n  team-rule-uses:\n");
    const block = yml.slice(at, yml.indexOf("\n\n", at));
    expect(block).toContain("required: false");
    expect(block).toContain('default: "off"');
    expect(step("upload").env.get("CODEPLUMB_TEAM_RULE_USES")).toBe(
      expr("inputs.team-rule-uses == 'on' && 'on' || 'off'"),
    );
  });

  it("warns once about a team-rule-uses value that is neither off nor on", () => {
    const run = (value: string) =>
      spawnSync("bash", ["-c", scriptOf("inputs")], {
        env: {
          PATH: process.env.PATH ?? "",
          CODEPLUMB_MODE: "comment",
          CODEPLUMB_RULE_USES_INPUT: value,
        },
        encoding: "utf8",
      });
    for (const ok of ["off", "on", "ON"]) expect(run(ok).stdout, ok).toBe("");
    const bad = run("yes\n::error::x");
    expect(bad.status).toBe(0);
    expect(bad.stdout.trim().split("\n")).toEqual([
      expect.stringMatching(
        /^::warning title=CodePlumb::team-rule-uses must be off or on, so it counts as off/,
      ),
    ]);
  });

  it("runs the upload step after the comment step, only with all three inputs set", () => {
    const all = steps().map((s) => s.id);
    expect(all.indexOf("upload")).toBeGreaterThan(all.indexOf("comment"));
    expect(step("upload").if).toBe(
      expr(
        "!cancelled() && inputs.landing-order != 'block' && inputs.team-server != '' && inputs.team-org != '' && inputs.team-token != '' && steps.install.outputs.failed == ''",
      ),
    );
    expect(step("upload").name).toBe("Upload to the team server");
  });

  it("gives the upload step the settled environment, and reads event values only from the environment", () => {
    const s = step("upload");
    expect([...s.env.keys()].sort()).toEqual(
      [
        "CLAUDE_PLUGIN_DATA",
        "CODEPLUMB_BRANCHES",
        "CODEPLUMB_DEFAULT_BRANCH",
        "CODEPLUMB_EVENT",
        "CODEPLUMB_EVENT_ACTION",
        "CODEPLUMB_EVENT_REF",
        "CODEPLUMB_HEAD_REPO",
        "CODEPLUMB_HOME",
        "CODEPLUMB_INDEX_FAILED",
        "CODEPLUMB_ORG",
        "CODEPLUMB_ORIGIN",
        "CODEPLUMB_PR",
        "CODEPLUMB_PRECISE",
        "CODEPLUMB_PR_BASE_BRANCH",
        "CODEPLUMB_PR_BASE_SHA",
        "CODEPLUMB_PR_CREATED_AT",
        "CODEPLUMB_PR_HEAD_REF",
        "CODEPLUMB_PR_HEAD_SHA",
        "CODEPLUMB_PR_MERGED",
        "CODEPLUMB_PR_OWNER",
        "CODEPLUMB_PR_TITLE",
        "CODEPLUMB_REF_NAME",
        "CODEPLUMB_REF_TYPE",
        "CODEPLUMB_SERVER",
        "CODEPLUMB_TEAM_RULE_USES",
        "CODEPLUMB_TOKEN",
        "GITHUB_TOKEN",
      ].sort(),
    );
    expect(s.env.get("CODEPLUMB_ORIGIN")).toBe(expr("inputs.origin"));
    expect(s.env.get("CODEPLUMB_SERVER")).toBe(expr("inputs.team-server"));
    expect(s.env.get("CODEPLUMB_ORG")).toBe(expr("inputs.team-org"));
    expect(s.env.get("CODEPLUMB_TOKEN")).toBe(expr("inputs.team-token"));
    expect(s.env.get("CODEPLUMB_INDEX_FAILED")).toBe(expr("steps.index.outputs.failed"));
    expect(s.env.get("CODEPLUMB_PR_MERGED")).toBe(expr("github.event.pull_request.merged"));
    expect(s.env.get("CODEPLUMB_BRANCHES")).toBe(expr("inputs.team-branches"));
    expect(s.env.get("GITHUB_TOKEN")).toBe(expr("github.token"));
    expect(s.env.get("CODEPLUMB_REF_TYPE")).toBe(expr("github.event.ref_type"));
    expect(s.env.get("CODEPLUMB_EVENT_REF")).toBe(expr("github.event.ref"));
    expect(uploadScript()).toContain('node "$CODEPLUMB_HOME/dist/upload.js"');
    expect(uploadScript()).not.toContain(expr("").slice(0, 3));
  });

  it("has one team-branches input, off by default", () => {
    expect(yml.match(/^ {2}team-branches:/gm)).toHaveLength(1);
    const at = yml.indexOf("\n  team-branches:\n");
    const block = yml.slice(at, yml.indexOf("\n\n", at));
    expect(block).toContain("required: false");
    expect(block).toContain('default: "off"');
  });

  it("skips the index, embed and comment steps on a delete event, and the install and upload steps stay", () => {
    for (const id of ["index", "embed", "check", "comment"]) {
      expect(step(id).if, id).toContain("github.event_name != 'delete'");
    }
    expect(yml.match(/github\.event_name != 'delete'/g)).toHaveLength(4);
    expect(step("install").if).toBe("");
    expect(step("upload").if).not.toContain("delete");
  });

  it("keeps the GitHub token in the comment step's CODEPLUMB_TOKEN", () => {
    expect(step("comment").env.get("CODEPLUMB_TOKEN")).toBe(expr("inputs.github-token"));
    expect(step("comment").env.get("CODEPLUMB_TOKEN")).not.toContain("team-token");
  });

  it("skips the index, embed and comment steps on a closed pull request, and the install step stays", () => {
    for (const id of ["index", "embed", "check", "comment"]) {
      expect(step(id).if, id).toContain("github.event.action != 'closed'");
    }
    expect(step("install").if).toBe("");
    expect(step("upload").if).not.toContain("closed");
  });

  it("never uses pull_request_target", () => {
    expect(yml).not.toContain("pull_request_target");
  });

  describe("which steps run for an event", () => {
    // Evaluates the `if` of a step for a context. Only what action.yml uses: contexts, ==, !=, &&, ||, !, cancelled().
    const runs = (step: Step, ctx: Record<string, string>): boolean => {
      if (step.if === "") return true;
      const code = step.if
        .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
        .replace(/cancelled\(\)/g, "false")
        .replace(/\b(?:inputs|steps|github)\.[A-Za-z0-9_.-]+/g, (path) => JSON.stringify(ctx[path] ?? ""));
      return new Function(`return (${code});`)() as boolean;
    };
    const team = {
      "inputs.team-server": "https://team.example.test",
      "inputs.team-org": "acme",
      "inputs.team-token": "t",
    };
    const ran = (ctx: Record<string, string>): string[] =>
      steps()
        .filter((s) => runs(s, { "inputs.mode": "comment", ...team, ...ctx }))
        .map((s) => s.id || s.name);

    it("a push runs install, index and upload, and not the comment: it has nothing to review", () => {
      const got = ran({ "github.event_name": "push" });
      expect(got).toContain("install");
      expect(got).toContain("index");
      expect(got).toContain("upload");
      expect(got).not.toContain("comment");
      expect(got).not.toContain("embed");
      // every step that runs on a push is one that cannot fail the job: the comment script, which throws without a
      // pull request to review, is not among them
      expect(got.filter((id) => !["install", "index", "upload"].includes(id))).toEqual([
        "inputs",
        "Set up Node 26",
      ]);
    });

    it("a delete event runs install and upload only: there is nothing to index or comment on", () => {
      const got = ran({ "github.event_name": "delete", "inputs.embed": "true" });
      expect(got).toEqual(["inputs", "Set up Node 26", "install", "upload"]);
    });

    it("a push with embed set still skips the embed step, which only serves the comment", () => {
      expect(ran({ "github.event_name": "push", "inputs.embed": "true" })).not.toContain("embed");
    });

    it("a pull request update runs every step", () => {
      const got = ran({
        "github.event_name": "pull_request",
        "github.event.pull_request": "{}",
        "github.event.action": "opened",
        "inputs.embed": "true",
      });
      expect(got).toEqual([
        "inputs",
        "Set up Node 26",
        "install",
        "index",
        "embed",
        "check",
        "comment",
        "upload",
      ]);
    });

    it("a closed pull request runs install and upload only", () => {
      const got = ran({
        "github.event_name": "pull_request",
        "github.event.pull_request": "{}",
        "github.event.action": "closed",
        "inputs.embed": "true",
      });
      expect(got).toEqual(["inputs", "Set up Node 26", "install", "upload"]);
    });

    it("a push to a non-default branch behaves like any push: no comment", () => {
      const got = ran({ "github.event_name": "push", "github.ref_name": "feature" });
      expect(got).not.toContain("comment");
      expect(got).toContain("index");
    });

    it.each(["synchronize", "reopened"])("a pull request %s runs every step", (action) => {
      const got = ran({
        "github.event_name": "pull_request",
        "github.event.pull_request": "{}",
        "github.event.action": action,
        "inputs.embed": "true",
      });
      expect(got).toEqual([
        "inputs",
        "Set up Node 26",
        "install",
        "index",
        "embed",
        "check",
        "comment",
        "upload",
      ]);
    });

    it("a pull_request_review event carries a pull request, so the comment runs", () => {
      const got = ran({
        "github.event_name": "pull_request_review",
        "github.event.pull_request": "{}",
        "github.event.action": "submitted",
      });
      expect(got).toContain("comment");
    });

    it.each([
      ["none", {}],
      ["only base", { "inputs.base": "a" }],
      ["only head", { "inputs.head": "b" }],
    ])("a workflow_dispatch with %s of base and head skips the comment", (_name, inputs) => {
      const got = ran({ "github.event_name": "workflow_dispatch", ...inputs });
      expect(got).not.toContain("comment");
      expect(got).not.toContain("embed");
    });

    it("a schedule skips the comment and reaches the upload step, which logs and uploads nothing", () => {
      const got = ran({ "github.event_name": "schedule" });
      expect(got).not.toContain("comment");
      expect(got).toContain("upload");
    });

    it("a run with base and head inputs set still comments (the summary path)", () => {
      const got = ran({ "github.event_name": "workflow_dispatch", "inputs.base": "a", "inputs.head": "b" });
      expect(got).toContain("comment");
    });
  });

  describe("landing-order: block", () => {
    const block = {
      "github.event_name": "pull_request",
      "github.event.pull_request": "{}",
      "github.event.action": "opened",
      "inputs.landing-order": "block",
      "inputs.embed": "true",
      "inputs.team-server": "https://team.example.test",
      "inputs.team-org": "acme",
      "inputs.team-token": "t",
    };
    const ran = (ctx: Record<string, string>): string[] =>
      steps()
        .filter((s) => {
          if (s.if === "") return true;
          const code = s.if
            .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
            .replace(/cancelled\(\)/g, "false")
            .replace(/\b(?:inputs|steps|github)\.[A-Za-z0-9_.-]+/g, (path) =>
              JSON.stringify(ctx[path] ?? ""),
            );
          return new Function(`return (${code});`)() as boolean;
        })
        .map((s) => s.id || s.name);

    it.each(["comment", "check", "both"])(
      "runs no index, gate, comment or upload step in mode %s",
      (mode) => {
        for (const action of ["opened", "synchronize", "closed"]) {
          expect(ran({ ...block, "inputs.mode": mode, "github.event.action": action })).toEqual([
            "inputs",
            "Set up Node 26",
            "install",
            "landing",
          ]);
        }
      },
    );

    it("runs the landing order step with no other value", () => {
      for (const value of ["off", "warn", ""]) {
        expect(ran({ ...block, "inputs.landing-order": value })).not.toContain("landing");
      }
    });

    it("gives the step the environment it reads, with no workflow expression in its script", () => {
      const s = step("landing");
      expect([...s.env.keys()].sort()).toEqual(
        [
          "CLAUDE_PLUGIN_DATA",
          "CODEPLUMB_EVENT",
          "CODEPLUMB_HEAD_REPO",
          "CODEPLUMB_HEAD_SHA",
          "CODEPLUMB_HOME",
          "CODEPLUMB_INSTALL_FAILED",
          "CODEPLUMB_PR",
          "CODEPLUMB_PRECISE",
          "CODEPLUMB_TEAM_ORG",
          "CODEPLUMB_TEAM_SERVER",
          "CODEPLUMB_TEAM_TOKEN",
          "CODEPLUMB_TOKEN",
        ].sort(),
      );
      expect(s.env.get("CODEPLUMB_TOKEN")).toBe(expr("inputs.github-token"));
      expect(scriptOf("landing")).toContain('node "$CODEPLUMB_HOME/dist/landing-order.js"');
      expect(scriptOf("landing")).not.toContain(expr("").slice(0, 3));
    });

    const script = (env: Record<string, string>) => {
      const dir = mkdtempSync(join(tmpdir(), "codeplumb-yml-landing-"));
      try {
        writeFileSync(join(dir, "post-failure.sh"), 'echo "post=$CODEPLUMB_POST"\n');
        return spawnSync("bash", ["-c", scriptOf("landing")], {
          env: {
            PATH: process.env.PATH ?? "",
            GITHUB_ACTION_PATH: dir,
            GITHUB_REPOSITORY: "octo/repo",
            CODEPLUMB_HOME: join(dir, "none"),
            CODEPLUMB_EVENT: "pull_request",
            CODEPLUMB_HEAD_REPO: "octo/repo",
            CODEPLUMB_INSTALL_FAILED: "",
            ...env,
          },
          encoding: "utf8",
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("runs after a failed install too, and leaves the run's own check to post-failure.sh", () => {
      expect(step("landing").if).not.toContain("steps.install");
      const r = script({ CODEPLUMB_INSTALL_FAILED: "download failed" });
      expect([r.status, r.stdout.trim()]).toEqual([0, "post=landing"]);
    });

    it("warns once, and does the same, when the installed version has no landing order script", () => {
      const r = script({});
      expect(r.status).toBe(0);
      expect(r.stdout.trim().split("\n")).toEqual([
        expect.stringMatching(/^::warning .*no landing order step/),
        "post=landing",
      ]);
    });

    it("writes nothing in a fork's run or outside a pull_request event", () => {
      for (const env of [{ CODEPLUMB_HEAD_REPO: "someone/repo" }, { CODEPLUMB_EVENT: "push" }] as Record<
        string,
        string
      >[]) {
        const r = script({ CODEPLUMB_INSTALL_FAILED: "download failed", ...env });
        expect([r.status, r.stdout.trim()]).toEqual([0, ""]);
      }
    });
  });

  describe("mode", () => {
    const pull = {
      "github.event_name": "pull_request",
      "github.event.pull_request": "{}",
      "github.event.action": "opened",
    };
    const evalIf = (st: Step, ctx: Record<string, string>): boolean => {
      const code = st.if
        .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
        .replace(/cancelled\(\)/g, "false")
        .replace(/\b(?:inputs|steps|github)\.[A-Za-z0-9_.-]+/g, (path) => JSON.stringify(ctx[path] ?? ""));
      return new Function(`return (${code});`)() as boolean;
    };
    const order = (ctx: Record<string, string>): string[] =>
      steps()
        .filter((s) => s.if === "" || evalIf(s, ctx))
        .map((s) => s.id || s.name)
        .filter((id) => id === "check" || id === "comment");

    it("defaults to comment, and the default runs the gate step and then the comment step", () => {
      const at = yml.indexOf("\n  mode:\n");
      expect(at).toBeGreaterThan(-1);
      const block = yml.slice(at, yml.indexOf("\n\n", at));
      expect(block).toContain("required: false");
      expect(block).toContain('default: "comment"');
      expect(step("inputs").env.get("CODEPLUMB_MODE")).toBe(expr("inputs.mode"));
      expect(order({ ...pull, "inputs.mode": "comment" })).toEqual(["check", "comment"]);
    });

    it("check runs the gate step and not the comment step; both runs both, the gate step first", () => {
      expect(order({ ...pull, "inputs.mode": "check" })).toEqual(["check"]);
      expect(order({ ...pull, "inputs.mode": "both" })).toEqual(["check", "comment"]);
      expect(step("check").env.get("CODEPLUMB_MODE")).toBe(expr("inputs.mode"));
      // the upload step does not depend on the mode
      expect(step("upload").if).not.toContain("inputs.mode");
      expect(yml).toContain("check-run-url:");
      expect(yml).toContain(expr("steps.check.outputs.check-run-url"));
    });

    it("a failed install in check mode runs post-failure.sh with CODEPLUMB_POST=check", () => {
      const dirName = mkdtempSync(join(tmpdir(), "codeplumb-yml-"));
      try {
        writeFileSync(
          join(dirName, "post-failure.sh"),
          'echo "post=${CODEPLUMB_POST:-} fork=${CODEPLUMB_FORK:-} sha=${CODEPLUMB_HEAD_SHA:-}" >> "$MARKER"\n',
        );
        const marker = join(dirName, "marker.txt");
        const run = (mode: string): number | null =>
          spawnSync("bash", ["-c", scriptOf("check")], {
            env: {
              PATH: process.env.PATH ?? "",
              GITHUB_ACTION_PATH: dirName,
              GITHUB_REPOSITORY: "octo/repo",
              RUNNER_TEMP: dirName,
              MARKER: marker,
              CODEPLUMB_MODE: mode,
              CODEPLUMB_INSTALL_FAILED: "download failed",
              CODEPLUMB_HEAD_REPO: "someone/repo",
              CODEPLUMB_HEAD_SHA: "f".repeat(40),
              CODEPLUMB_HOME: "",
            },
            encoding: "utf8",
          }).status;
        expect(run("comment")).toBe(0);
        expect(existsSync(marker)).toBe(false);
        expect(run("check")).toBe(0);
        expect(run("both")).toBe(0);
        expect(readFileSync(marker, "utf8").trim().split("\n")).toEqual([
          `post=check fork=true sha=${"f".repeat(40)}`,
          `post=check fork=true sha=${"f".repeat(40)}`,
        ]);
      } finally {
        rmSync(dirName, { recursive: true, force: true });
      }
    });

    it("fails the first step with the exact message for an unknown mode, and passes the three modes", () => {
      expect(steps()[0]?.id).toBe("inputs");
      expect(steps()[0]?.name).toBe("Check the inputs");
      const run = (mode: string) =>
        spawnSync("bash", ["-c", scriptOf("inputs")], {
          env: { PATH: process.env.PATH ?? "", CODEPLUMB_MODE: mode },
          encoding: "utf8",
        });
      const bad = run("strict");
      expect(bad.status).toBe(1);
      expect(bad.stdout.trim()).toBe(
        "::error title=CodePlumb::mode must be comment, check or both (got strict)",
      );
      for (const ok of ["comment", "check", "both"]) expect(run(ok).status, ok).toBe(0);
      expect(run("").status).toBe(1);
      // a value that tries to start a second workflow command stays on one line
      expect(run("x\n::warning::y").stdout.trim().split("\n")).toHaveLength(1);
    });

    it("has a gate step whose if has no mode test, and no workflow expression in its script", () => {
      const s = step("check");
      expect(s.name).toBe("Check the pull request");
      expect(s.if).toBe(
        expr(
          "!cancelled() && inputs.landing-order != 'block' && github.event.action != 'closed' && github.event_name != 'delete' && (github.event.pull_request || (inputs.base != '' && inputs.head != ''))",
        ),
      );
      expect(s.if).not.toContain("mode");
      expect(scriptOf("check")).not.toContain(expr("").slice(0, 3));
      expect(scriptOf("check")).toContain('node "$CODEPLUMB_HOME/dist/check.js"');
    });

    it("gives the gate step exactly the settled environment", () => {
      expect([...step("check").env.keys()].sort()).toEqual(
        [
          "CLAUDE_PLUGIN_DATA",
          "CODEPLUMB_BASE",
          "CODEPLUMB_FAILURE",
          "CODEPLUMB_HEAD",
          "CODEPLUMB_HEAD_REPO",
          "CODEPLUMB_HEAD_SHA",
          "CODEPLUMB_HOME",
          "CODEPLUMB_INSTALL_FAILED",
          "CODEPLUMB_MODE",
          "CODEPLUMB_PR",
          "CODEPLUMB_PRECISE",
          "CODEPLUMB_PR_AUTHOR",
          "CODEPLUMB_TEAM_BOUNDARY_CHECK",
          "CODEPLUMB_TEAM_ORG",
          "CODEPLUMB_TEAM_SERVER",
          "CODEPLUMB_TEAM_TOKEN",
          "CODEPLUMB_TOKEN",
        ].sort(),
      );
      expect(step("check").env.get("CODEPLUMB_TOKEN")).toBe(expr("inputs.github-token"));
      expect(step("check").env.get("CODEPLUMB_HEAD_SHA")).toBe(expr("github.event.pull_request.head.sha"));
      expect(step("check").env.get("CODEPLUMB_PR_AUTHOR")).toBe(expr("github.event.pull_request.user.login"));
      expect(yml).toContain("gate-conclusion:");
      expect(yml).toContain(expr("steps.check.outputs.gate-conclusion"));
    });
  });

  describe("the team inputs warning", () => {
    const set = {
      CODEPLUMB_TEAM_SERVER: "https://team.example.test",
      CODEPLUMB_TEAM_ORG: "acme-org",
      CODEPLUMB_TEAM_TOKEN: "secret-token",
    };
    const run = (env: Record<string, string>) => {
      const r = spawnSync("bash", ["-c", scriptOf("inputs")], {
        env: {
          PATH: process.env.PATH ?? "",
          GITHUB_REPOSITORY: "octo/repo",
          CODEPLUMB_MODE: "comment",
          CODEPLUMB_PR: "",
          CODEPLUMB_HEAD_REPO: "",
          ...env,
        },
        encoding: "utf8",
      });
      expect(r.status).toBe(0);
      expect(r.stderr).toBe("");
      return r.stdout.trim();
    };
    const warning = (names: string): string =>
      `::warning title=CodePlumb::team uploads are off: ${names} is empty. Check the repository secrets.`;

    it("says nothing when none or all of the team inputs are set", () => {
      expect(run({})).toBe("");
      expect(run(set)).toBe("");
    });

    it("names the empty inputs, never a value", () => {
      expect(run({ ...set, CODEPLUMB_TEAM_TOKEN: "" })).toBe(warning("team-token"));
      expect(run({ ...set, CODEPLUMB_TEAM_ORG: "", CODEPLUMB_TEAM_TOKEN: "" })).toBe(
        warning("team-org, team-token"),
      );
    });

    it("leaves the warning to the landing order step with landing-order: block", () => {
      expect(run({ ...set, CODEPLUMB_TEAM_TOKEN: "", CODEPLUMB_LANDING_ORDER: "block" })).toBe("");
    });

    it("warns on a pull request from the same repository, not on one from a fork", () => {
      const partly = { ...set, CODEPLUMB_TEAM_TOKEN: "", CODEPLUMB_PR: "7" };
      expect(run({ ...partly, CODEPLUMB_HEAD_REPO: "octo/repo" })).toBe(warning("team-token"));
      expect(run({ ...partly, CODEPLUMB_HEAD_REPO: "someone/repo" })).toBe("");
      // a fork that was deleted has no head repository
      expect(run(partly)).toBe("");
    });

    it("gets every value from the environment, none from the script text", () => {
      expect(Object.fromEntries(step("inputs").env)).toEqual({
        CODEPLUMB_MODE: expr("inputs.mode"),
        CODEPLUMB_TEAM_SERVER: expr("inputs.team-server"),
        CODEPLUMB_TEAM_ORG: expr("inputs.team-org"),
        CODEPLUMB_TEAM_TOKEN: expr("inputs.team-token"),
        CODEPLUMB_PR: expr("github.event.pull_request.number"),
        CODEPLUMB_HEAD_REPO: expr("github.event.pull_request.head.repo.full_name"),
        CODEPLUMB_LANDING_ORDER: expr("inputs.landing-order"),
        CODEPLUMB_PRECISE_INPUT: expr("inputs.precise"),
        CODEPLUMB_ORIGIN: expr("inputs.origin"),
        CODEPLUMB_RULE_USES_INPUT: expr("inputs.team-rule-uses"),
      });
      expect(scriptOf("inputs")).not.toContain(expr("").slice(0, 3));
    });
  });

  describe("the upload step's script", () => {
    const run = (withFile: string | null) => {
      const dir = mkdtempSync(join(tmpdir(), "codeplumb-upload-step-"));
      try {
        mkdirSync(join(dir, "dist"));
        if (withFile !== null) writeFileSync(join(dir, "dist/upload.js"), withFile);
        const r = spawnSync("bash", ["-c", uploadScript()], {
          env: { PATH: process.env.PATH ?? "", CODEPLUMB_HOME: dir },
          encoding: "utf8",
        });
        return { status: r.status, out: r.stdout };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("warns once and exits 0 when the installed version has no upload script", () => {
      const r = run(null);
      expect(r.status).toBe(0);
      expect(r.out.trim().split("\n")).toHaveLength(1);
      expect(r.out).toContain(
        "::warning title=CodePlumb::the installed CodePlumb version has no upload step",
      );
    });

    it("turns a failing script into one warning and exit 0", () => {
      const r = run("process.exit(3);");
      expect(r.status).toBe(0);
      expect(r.out).toContain("::warning title=CodePlumb::upload failed");
    });

    it("runs the script and passes its output through when it works", () => {
      const r = run('console.log("fork: upload skipped");');
      expect(r.status).toBe(0);
      expect(r.out.trim()).toBe("fork: upload skipped");
    });
  });
});
