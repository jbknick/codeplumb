import { afterEach, describe, expect, it } from "vitest";
import { type Connected, call, connect, indexAndSync, makeRepo, type Repo } from "../testkit.js";

const repos: Repo[] = [];
const conns: Connected[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
  for (const r of repos.splice(0)) r.cleanup();
});

describe("codeplumb_tests", () => {
  it("selects minimal affected tests for working-tree edits and emits quoted commands without executing them", async () => {
    const repo = makeRepo({
      "src/lib/slug.test.ts":
        'import { slugify } from "./slug.js";\nexport const ok = slugify("A B") === "a-b";\n',
      "src/math.test.ts": 'import { clamp } from "./math.js";\nexport const ok = clamp(5, 0, 3) === 3;\n',
    });
    repos.push(repo);
    await indexAndSync(repo);
    repo.write(
      "src/lib/slug.ts",
      "export function slugify(input: string): string { return input.trim().toLowerCase(); }\n",
    );

    const conn = await connect(repo);
    conns.push(conn);
    const res = await call(conn.client, "codeplumb_tests", { working: true, mode: "safe" });
    expect(res.isError).toBe(false);
    expect(res.json.mode).toBe("safe");
    expect(res.json.scope).toBe("targeted");
    expect(res.json.selected).toEqual(["src/lib/slug.test.ts"]);
    expect(res.json.total_tests).toBe(2);
    expect((res.json.commands as { command: string }[])[0]?.command).toContain("'src/lib/slug.test.ts'");
  });

  it("returns tests_failed for an invalid range without crashing", async () => {
    const repo = makeRepo();
    repos.push(repo);
    await indexAndSync(repo);
    const conn = await connect(repo);
    conns.push(conn);
    const res = await call(conn.client, "codeplumb_tests", { range: "no-such-ref...HEAD" });
    expect(res.json).toMatchObject({ error: "tests_failed" });
  });
});
