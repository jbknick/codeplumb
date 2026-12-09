import { describe, expect, it } from "vitest";
import { planClojure } from "./plan-clojure.js";
import type { PlanContext } from "./run.js";

const c: PlanContext = {
  root: "/repo",
  repo: "r",
  dataDir: "/data",
  files: ["src/a.clj", "src/b.cljc"],
  packages: [],
  config: { timeoutMs: 1, concurrency: 1 },
  tmpDir: "/data/.clojure.tmp",
  out: (id) => `/data/.clojure.tmp/${id}/clojure.scip`,
};

describe("planClojure", () => {
  it("is one shard: clojure-lsp scip with the output path, run from the repo root", () => {
    expect(planClojure(c)).toEqual([
      {
        id: "main",
        cwd: "/repo",
        args: ["scip", "--output", "/data/.clojure.tmp/main/clojure.scip"],
        files: 2,
      },
    ]);
  });
});
