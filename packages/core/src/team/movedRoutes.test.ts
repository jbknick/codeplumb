import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeRepo, pathsFor, type TestRepo } from "../recipe/testkit.js";
import { buildCrossRepoOfHead, crossRepoKeys } from "./crossRepo.js";
import { buildChangeSetOfHead } from "./upload.js";

// A mount prefix edited in one file moves the routes another, untouched, file registers.
const hono = 'import { Hono } from "hono";\n';
const route = (name: string) => `${name}.get("/list", (c) => c.text("x"));\n`;
const router = (name: string) =>
  `${hono}export const ${name} = new Hono();\n${route(name)}${name}.post("/new", (c) => c.text("x"));\n`;
const app = (prefix: string) =>
  `${hono}import { users } from "./users";\nimport { health } from "./health";\nexport const app = new Hono();\napp.route("${prefix}", users);\napp.route("/health", health);\n`;
const files = {
  "package.json": JSON.stringify({ name: "api", dependencies: { hono: "4.0.0" } }),
  "src/app.ts": app("/v1"),
  "src/users.ts": router("users"),
  "src/health.ts": router("health"),
};

async function branch(edit: Record<string, string>): Promise<{ repo: TestRepo; head: string }> {
  const repo = await makeRepo(files, "api");
  repo.git(["remote", "add", "origin", "https://github.com/acme/api.git"]);
  repo.git(["checkout", "-q", "-b", "feat"]);
  for (const [p, text] of Object.entries(edit)) writeFileSync(join(repo.dir, p), text);
  repo.git(["add", "-A"]);
  repo.git(["commit", "-q", "-m", "edit"]);
  return { repo, head: repo.git(["rev-parse", "HEAD"]).trim() };
}

const input = (repo: TestRepo, head: string) => ({
  base: repo.git(["rev-parse", "HEAD~1"]).trim(),
  head,
  pr: 1,
  owner: "ana",
  head_ref: "feat",
  base_branch: "main",
});

const served = async (edit: Record<string, string>) => {
  const { repo, head } = await branch(edit);
  const built = await buildChangeSetOfHead(pathsFor(repo.dir), input(repo, head));
  expect(built.warnings.filter((w) => w.includes("routes"))).toEqual([]);
  return (built.changeSet.endpoints ?? []).map(
    (r) => `${r.method} /${r.segs.join("/")} ${r.file_id.split(":").pop()}`,
  );
};

describe("a change set whose edit moves routes of an untouched file", () => {
  it("carries the records of that file, and of no file whose paths are the same", async () => {
    expect(await served({ "src/app.ts": app("/v2") })).toEqual([
      "GET /v2/list src/users.ts",
      "POST /v2/new src/users.ts",
    ]);
  });

  it("sees a mount taken over by an added file", async () => {
    const moved = await served({
      "src/app.ts": app("/v1").replace('app.route("/v1", users);\n', ""),
      "src/more.ts": `${hono}import { users } from "./users";\nconst more = new Hono();\nmore.route("/v3", users);\n`,
    });
    expect(moved).toEqual(["GET /v3/list src/users.ts", "POST /v3/new src/users.ts"]);
  });

  it("carries nothing of the other files when no path moved", async () => {
    expect(await served({ "src/app.ts": `${app("/v1")}// a note\n` })).toEqual([]);
  });

  it("gives the cross-repo lookup the old paths, so they read as removed and the others as new", async () => {
    const { repo, head } = await branch({ "src/app.ts": app("/v2") });
    const own = await buildCrossRepoOfHead(pathsFor(repo.dir), input(repo, head));
    if (own.base === null || own.served === null) throw new Error("no base");
    const asked = crossRepoKeys(own.records, own.changed, { base: own.base, served: own.served });
    expect(
      asked.keys.map((k, i) => `${asked.removed[i] ? "-" : "+"}${k.method} /${k.segs.join("/")}`),
    ).toEqual(["-GET /v1/list", "-POST /v1/new", "+GET /v2/list", "+POST /v2/new"]);
  });
});
