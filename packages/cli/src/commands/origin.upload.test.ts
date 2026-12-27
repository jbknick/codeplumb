import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaths } from "@codeplumb/core";
import {
  type BugOriginReport,
  BugOriginReportSchema,
  BugOriginUploadSchema,
  PROTOCOL_VERSION,
  reportHash,
} from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// The built command against the fake team server: the report goes to stdout as always, and everything about the
// upload goes to stderr.

interface History {
  dir: string;
  git: (args: string[]) => string;
  cleanup: () => void;
}
type Step = { label: string; message: string; files?: Record<string, string | null> };
const kitPath = "../../../core/src/origin/testkit.js";
const indexPath = "../../../core/src/origin/testindex.js";
const { buildHistory } = (await import(/* @vite-ignore */ kitPath)) as {
  buildHistory: (steps: Step[]) => History;
};
const { CHAIN_FILES, replaceLine } = (await import(/* @vite-ignore */ indexPath)) as {
  CHAIN_FILES: Record<string, string>;
  replaceLine: (text: string, from: string, to: string) => string;
};

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../../..");
const USER_TOKEN = "tok-user-9f3a";

let bundleDir: string;
let cli: string;
let history: History;
let data: string;
let repo: string;
let fakes: FakeServer[] = [];
const tmpDirs: string[] = [];

const SLUG = "src/slug.ts";
const JOIN = '  const joined = words.join("-");';
const JOIN_FILTERED = '  const joined = words.filter(Boolean).join("-");';
const STRIP = "src/strip.ts";
const WS = 't.replace(/\\s+/g, " ")';

function steps(): Step[] {
  const slug2 = replaceLine(CHAIN_FILES[SLUG] as string, JOIN, JOIN_FILTERED);
  const strip3 = replaceLine(CHAIN_FILES[STRIP] as string, WS, 't.replace(/\\s+/g, "_")');
  return [
    { label: "p1", message: "Initial project (#1)", files: CHAIN_FILES },
    { label: "p2", message: "Skip empty words when joining (#2)", files: { [SLUG]: slug2 } },
    { label: "p3", message: "Underscore for runs (#3)", files: { [STRIP]: strip3 } },
    {
      label: "fix",
      message: "Fix slugify keeping empty words out (#4)",
      files: {
        [SLUG]: replaceLine(
          slug2,
          JOIN_FILTERED,
          '  const joined = words.filter((w) => w !== "").join("-");',
        ),
      },
    },
  ];
}

interface Run {
  code: number | null;
  out: string;
  err: string;
}

/** The built CLI in the history's directory; the event loop stays free so the fake server can answer. */
function run(args: string[], env: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn("node", [cli, ...args], {
      cwd: history.dir,
      env: {
        ...process.env,
        HOME: join(data, "home"),
        CLAUDE_PLUGIN_DATA: data,
        CODEPLUMB_SERVER: "",
        CODEPLUMB_ORG: "",
        CODEPLUMB_TOKEN: "",
        ...env,
      },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => {
      out += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      err += c.toString("utf8");
    });
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

async function server(protocolMax?: number): Promise<FakeServer> {
  const fake = await startFakeServer({
    tokens: ["gct_fake", USER_TOKEN],
    repo,
    ...(protocolMax === undefined ? {} : { protocolMax }),
  });
  fakes.push(fake);
  return fake;
}

const linked = (fake: FakeServer, over: Record<string, string> = {}): Record<string, string> => ({
  CODEPLUMB_SERVER: fake.url,
  CODEPLUMB_ORG: "acme",
  CODEPLUMB_TOKEN: USER_TOKEN,
  ...over,
});

function tempFile(name: string, text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "codeplumb-origin-upload-"));
  tmpDirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
}

beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "codeplumb-origin-upload-bundle-"));
  mkdirSync(join(bundleDir, ".claude-plugin"));
  copyFileSync(
    join(repoRoot, "plugin/.claude-plugin/plugin.json"),
    join(bundleDir, ".claude-plugin/plugin.json"),
  );
  symlinkSync(join(repoRoot, "node_modules"), join(bundleDir, "node_modules"), "dir");
  await build({
    entry: { cli: join(repoRoot, "packages/cli/src/main.ts") },
    outDir: join(bundleDir, "dist"),
    format: ["esm"],
    platform: "node",
    target: "node22",
    external: [
      "better-sqlite3",
      "sqlite-vec",
      "oxc-parser",
      "oxc-resolver",
      "@huggingface/transformers",
      "onnxruntime-node",
    ],
    esbuildOptions(o) {
      o.alias = { "@codeplumb/core": join(repoRoot, "packages/core/src/index.ts") };
    },
    silent: true,
    dts: false,
    config: false,
  });
  cli = join(bundleDir, "dist/cli.js");
  history = buildHistory(steps());
  data = mkdtempSync(join(tmpdir(), "codeplumb-origin-upload-data-"));
  repo = resolvePaths(history.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data }).repo;
  expect((await run(["init"])).code).toBe(0);
}, 90_000);

afterEach(async () => {
  await Promise.all(fakes.map((f) => f.close()));
  fakes = [];
});

afterAll(() => {
  rmSync(bundleDir, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  history.cleanup();
});

describe("codeplumb origin --pr N --upload", () => {
  it("uploads the report, prints the same stdout as without --upload, and says so on stderr", async () => {
    const fake = await server();
    const plain = await run(["origin", "--pr", "4"]);
    const json = await run(["origin", "--pr", "4", "--json"]);
    const text = await run(["origin", "--pr", "4", "--upload"], linked(fake));
    expect(text.code).toBe(0);
    expect(text.out).toBe(plain.out);
    expect(text.err).toBe("report uploaded (PR #4)\n");
    const stored = fake.state.bugOrigins(repo);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.explanation).toBeNull();
    const asJson = await run(["origin", "--pr", "4", "--json", "--upload"], linked(fake));
    expect(asJson.out).toBe(json.out);
    expect(asJson.err).toBe("report uploaded (PR #4)\n");
    // What the server holds parses with the schema and is the report that was printed.
    expect(BugOriginReportSchema.parse(stored[0]?.report)).toEqual(JSON.parse(json.out));
    expect(fake.state.bugOrigins(repo)).toHaveLength(1); // the second upload replaced the first
  });

  it("still uploads when team.originUpload, which switches off only the MCP tool, is false", async () => {
    const fake = await server();
    const paths = resolvePaths(history.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
    const team = { server: fake.url, org: "acme", originUpload: false };
    writeFileSync(paths.configPath, JSON.stringify({ team }));
    try {
      const r = await run(["origin", "--pr", "4", "--upload"], linked(fake));
      expect(r.err).toBe("report uploaded (PR #4)\n");
      expect(fake.state.bugOrigins(repo)).toHaveLength(1);
    } finally {
      rmSync(paths.configPath);
    }
  });

  it("uploads as a CI token too", async () => {
    const fake = await server();
    const r = await run(["origin", "--pr", "4", "--upload"], linked(fake, { CODEPLUMB_TOKEN: "gct_fake" }));
    expect(r.err).toBe("report uploaded (PR #4)\n");
    expect(r.code).toBe(0);
  });

  it("sends nothing to a server below the route's version and says so, with the same stdout and exit 0", async () => {
    const fake = await server(PROTOCOL_VERSION - 1);
    const plain = await run(["origin", "--pr", "4"]);
    const r = await run(["origin", "--pr", "4", "--upload"], linked(fake));
    expect(r.code).toBe(0);
    expect(r.out).toBe(plain.out);
    expect(r.err).toBe("report not uploaded: the team server does not support bug-origin reports yet\n");
    expect(fake.state.bugOrigins(repo)).toEqual([]);
  });

  it("says why when no team is linked or nobody is signed in, and exits 0", async () => {
    const fake = await server();
    const plain = await run(["origin", "--pr", "4"]);
    const none = await run(["origin", "--pr", "4", "--upload"]);
    expect(none.code).toBe(0);
    expect(none.out).toBe(plain.out);
    expect(none.err).toBe(
      "report not uploaded: Not linked. Run codeplumb team link --server <url> --org <slug>.\n",
    );
    const noToken = await run(["origin", "--pr", "4", "--upload"], linked(fake, { CODEPLUMB_TOKEN: "" }));
    expect(noToken.code).toBe(0);
    expect(noToken.err).toBe("report not uploaded: not signed in; run codeplumb team login\n");
    expect(fake.state.bugOrigins(repo)).toEqual([]);
  });

  it("says so when the server cannot be reached, is not accepted or refuses, and exits 0", async () => {
    const fake = await server();
    const down = await run(
      ["origin", "--pr", "4", "--upload"],
      linked(fake, { CODEPLUMB_SERVER: "http://127.0.0.1:1" }),
    );
    expect(down.code).toBe(0);
    expect(down.err).toBe("report not uploaded: the team server could not be reached\n");
    const bad = await run(["origin", "--pr", "4", "--upload"], linked(fake, { CODEPLUMB_TOKEN: "nope" }));
    expect(bad.code).toBe(0);
    expect(bad.err).toBe(
      "report not uploaded: the server did not accept the token; run codeplumb team login\n",
    );
    const other = await run(
      ["origin", "--pr", "4", "--upload"],
      linked(fake, { CODEPLUMB_ORG: "elsewhere" }),
    );
    expect(other.code).toBe(0);
    expect(other.err).toBe("report not uploaded: this token may not upload to this repository\n");
    expect(fake.state.bugOrigins(repo)).toEqual([]);
  });

  it("--range and --working with --upload are usage errors (exit 2) and send nothing", async () => {
    const fake = await server();
    for (const form of [["HEAD~1...HEAD"], ["--working"]]) {
      const r = await run(["origin", ...form, "--upload"], linked(fake));
      expect(r.code).toBe(2);
      expect(r.err).toBe("codeplumb: --upload needs --pr\n");
      expect(r.out).toBe("");
    }
    const orphan = await run(["origin", "--pr", "4", "--report", "r.json"], linked(fake));
    expect(orphan.code).toBe(2);
    expect(orphan.err).toBe("codeplumb: --report and --explanation go with --upload\n");
    expect(fake.state.bugOrigins(repo)).toEqual([]);
  });
});

describe("codeplumb origin --upload --report and --explanation", () => {
  it("--report sends a report file instead of building one", async () => {
    const fake = await server();
    const json = await run(["origin", "--pr", "4", "--json"]);
    const file = tempFile("report.json", json.out);
    const r = await run(["origin", "--pr", "4", "--upload", "--report", file, "--json"], linked(fake));
    expect(r.code).toBe(0);
    expect(r.out).toBe(json.out);
    expect(r.err).toBe("report uploaded (PR #4)\n");
    expect(fake.state.bugOrigins(repo)[0]?.report).toEqual(JSON.parse(json.out));
  });

  it("an invalid report file, or one for another pull request, exits 1 with the reason and sends nothing", async () => {
    const fake = await server();
    const json = await run(["origin", "--pr", "4", "--json"]);
    const cases: [string, string][] = [
      [join(tmpdir(), "codeplumb-no-such-report.json"), "cannot be read"],
      [tempFile("bad.json", "{not json"), "is not valid JSON"],
      [tempFile("shape.json", '{"v":1}'), "is not a bug-origin report"],
      [tempFile("big.json", ` ${"x".repeat(1024 * 1024)}`), "is larger than 1 MiB"],
    ];
    for (const [file, reason] of cases) {
      const r = await run(["origin", "--pr", "4", "--upload", "--report", file], linked(fake));
      expect(r.code).toBe(1);
      expect(r.out).toBe("");
      expect(r.err).toContain(reason);
    }
    // A FIFO (no writer), a directory and /dev/zero are not regular files: refused at once, never read.
    const fifo = join(dirname(tempFile("x", "")), "pipe");
    execFileSync("mkfifo", [fifo]);
    for (const special of [fifo, tmpdir(), "/dev/zero"]) {
      for (const flag of ["--report", "--explanation"]) {
        const r = await run(["origin", "--pr", "4", "--upload", flag, special], linked(fake));
        expect(r.code).toBe(1);
        expect(r.out).toBe("");
        expect(r.err).toContain("is not a regular file");
      }
    }
    const other = await run(
      ["origin", "--pr", "5", "--upload", "--report", tempFile("r.json", json.out)],
      linked(fake),
    );
    expect(other.code).toBe(1);
    expect(other.err).toContain("is not the report of PR #5");
    expect(fake.state.bugOrigins(repo)).toEqual([]);
  });

  it("--head with --report refuses a report of another head, and accepts the report's own head", async () => {
    const fake = await server();
    const json = await run(["origin", "--pr", "4", "--json"]);
    const file = tempFile("head.json", json.out);
    const own = (JSON.parse(json.out) as { fix: { head: string } }).fix.head;
    const other = own === "f".repeat(40) ? "e".repeat(40) : "f".repeat(40);
    const bad = await run(
      ["origin", "--pr", "4", "--upload", "--report", file, "--head", other],
      linked(fake),
    );
    expect(bad.code).toBe(1);
    expect(bad.out).toBe("");
    expect(bad.err).toContain("is not the report of head");
    expect(fake.state.bugOrigins(repo)).toEqual([]);
    const good = await run(
      ["origin", "--pr", "4", "--upload", "--report", file, "--head", own],
      linked(fake),
    );
    expect(good.code).toBe(0);
    expect(good.err).toBe("report uploaded (PR #4)\n");
    const malformed = await run(
      ["origin", "--pr", "4", "--upload", "--report", file, "--head", "abc"],
      linked(fake),
    );
    expect(malformed.code).toBe(2);
    const withBase = await run(
      ["origin", "--pr", "4", "--upload", "--report", file, "--base", own],
      linked(fake),
    );
    expect(withBase.code).toBe(2);
  });

  it("--explanation attaches a checked explanation; one that does not fit the report exits 1 and sends nothing", async () => {
    const fake = await server();
    const json = await run(["origin", "--pr", "4", "--json"]);
    const report = BugOriginReportSchema.parse(JSON.parse(json.out)) as BugOriginReport;
    const explanation = {
      v: 1,
      report_hash: await reportHash(report),
      model: "test-model",
      summary: "The earlier changes below touch the fixed code.",
      entries: report.likely.map((c) => ({
        key: c.key,
        why: "It last wrote most of the fixed lines.",
        next_step: "Read that change first.",
      })),
      caveats: ["Blame shows who last touched a line."],
    };
    const good = tempFile("explanation.json", JSON.stringify(explanation));
    const plain = await run(["origin", "--pr", "4"]);
    const r = await run(["origin", "--pr", "4", "--upload", "--explanation", good], linked(fake));
    expect(r.code).toBe(0);
    expect(r.out).toBe(plain.out);
    expect(r.err).toBe("report uploaded (PR #4)\n");
    const { pr: _pr, ...held } = fake.state.bugOrigins(repo)[0] as { pr: number };
    const sent = BugOriginUploadSchema.parse(held);
    expect(sent.explanation).toEqual(explanation);

    const wrong = tempFile("wrong.json", JSON.stringify({ ...explanation, report_hash: "0".repeat(64) }));
    const bad = await run(["origin", "--pr", "4", "--upload", "--explanation", wrong], linked(fake));
    expect(bad.code).toBe(1);
    expect(bad.out).toBe("");
    expect(bad.err).toContain("does not fit the report (hash_mismatch)");
    const junk = await run(
      ["origin", "--pr", "4", "--upload", "--explanation", tempFile("j.json", "nope")],
      linked(fake),
    );
    expect(junk.code).toBe(1);
    expect(junk.err).toContain("is not valid JSON");
    expect(fake.state.bugOrigins(repo)).toHaveLength(1);
    expect(readFileSync(good, "utf8")).toContain("test-model");
  });
});
