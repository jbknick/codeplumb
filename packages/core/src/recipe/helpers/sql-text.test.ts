import { describe, expect, it } from "vitest";
import { expectProportional } from "../../testing/ratio.js";
import { cleanSql, lineInText, looksLikeSql, placeholder, refTarget, scanSql } from "./sql-text.js";

const refs = (sql: string) => scanSql(sql).map((r) => `${r.kind}:${r.ref}`);

describe("sql-text", () => {
  it("reads SELECT ... FROM and JOIN, writes INSERT INTO, UPDATE, DELETE FROM, declares CREATE TABLE", () => {
    expect(refs("SELECT * FROM jobs j JOIN queues q ON q.id = j.queue_id")).toEqual([
      "read:jobs",
      "read:queues",
    ]);
    expect(refs("INSERT INTO jobs (id) VALUES ($1)")).toEqual(["write:jobs"]);
    expect(refs("UPDATE jobs SET state = 'done' WHERE id = $1")).toEqual(["write:jobs"]);
    expect(refs("update jobs as j set state = 'x'")).toEqual(["write:jobs"]);
    expect(refs("DELETE FROM jobs WHERE id = $1")).toEqual(["write:jobs"]);
    expect(refs("TRUNCATE TABLE jobs")).toEqual(["write:jobs"]);
    expect(refs("CREATE TABLE IF NOT EXISTS public.jobs (id int)")).toEqual(["create:public.jobs"]);
  });

  it("does not take the table of DELETE FROM as a read, and skips function calls after FROM", () => {
    expect(refs("DELETE FROM jobs")).toEqual(["write:jobs"]);
    expect(refs("SELECT * FROM generate_series(1, 3)")).toEqual([]);
  });

  it("skips names a WITH clause defines, and reads the tables around them", () => {
    expect(
      refs("WITH recent AS (SELECT * FROM jobs) SELECT * FROM recent r JOIN queues q ON q.id = r.q"),
    ).toEqual(["read:jobs", "read:queues"]);
  });

  it("reads comma-separated tables after FROM, with and without aliases", () => {
    expect(refs("SELECT 1 FROM a x, b y, c WHERE x.id = y.id")).toEqual(["read:a", "read:b", "read:c"]);
  });

  it("ignores comments and string literals", () => {
    expect(refs("-- FROM hidden\nSELECT 'FROM nowhere' AS s FROM real /* JOIN gone */")).toEqual([
      "read:real",
    ]);
    expect(cleanSql("a 'b c' --d\ne")).toHaveLength("a 'b c' --d\ne".length);
    expect(cleanSql("a /* x\ny */ b /* open")).toBe("a     \n     b /* open");
    expect(looksLikeSql("/* SELECT x FROM y */ nothing")).toBe(false);
    expect(looksLikeSql("/* c */ SELECT x FROM y")).toBe(true);
  });

  it("cleans a long run of unclosed comment openers in linear time", { timeout: 120_000, retry: 2 }, () => {
    const run = (n: number) => "/* a ".repeat(n);
    expect(cleanSql(run(50_000))).toBe(run(50_000));
    expectProportional(
      () => cleanSql(run(6250)),
      () => cleanSql(run(50_000)),
      8,
    );
  });

  it("keeps schema-qualified and quoted names, and tells the table from a substitution", () => {
    const r = scanSql(`SELECT * FROM ${placeholder(0)}.job JOIN "My Table" ON true`);
    expect(r.map((x) => refTarget(x.ref))).toEqual([{ name: "job" }, { name: "My Table" }]);
    const rt = scanSql(`SELECT * FROM ${placeholder(0)}.${placeholder(1)}`);
    expect(refTarget(rt[0]?.ref ?? "")).toEqual({ placeholder: 1 });
  });

  it("recognizes text that holds a statement shape anywhere", () => {
    expect(looksLikeSql("select a from b")).toBe(true);
    expect(looksLikeSql("(SELECT x FROM y)")).toBe(true);
    expect(looksLikeSql("INSERT INTO t")).toBe(true);
    expect(looksLikeSql("hello from the other side")).toBe(false);
    expect(looksLikeSql("-- SELECT a FROM b")).toBe(false);
  });

  it("does not take the CSS class or the verb `truncate` for a statement", () => {
    for (const text of [
      "truncate font-medium",
      "min-w-0 flex-1 truncate text-sm",
      "truncate block",
      "Truncate long names",
    ]) {
      expect(looksLikeSql(text)).toBe(false);
      expect(refs(text)).toEqual([]);
    }
    expect(refs("TRUNCATE jobs, queues")).toEqual(["write:jobs"]);
    expect(refs("truncate table jobs")).toEqual(["write:jobs"]);
    expect(refs("truncate jobs;")).toEqual(["write:jobs"]);
    expect(refs("truncate only jobs restart identity cascade")).toEqual(["write:jobs"]);
    expect(refs(`TRUNCATE ${placeholder(0)}.job`)).toHaveLength(1);
    for (const text of ["TRUNCATE jobs", "truncate table jobs", "truncate jobs cascade"])
      expect(looksLikeSql(text)).toBe(true);
  });

  it("does not take a sentence with `delete ... from` for a statement", () => {
    const p = placeholder(0);
    for (const text of [
      `No emails to delete from ${p}`,
      `Delete messages from ${p}`,
      "what to delete from here",
    ]) {
      expect(looksLikeSql(text)).toBe(false);
      expect(refs(text).filter((r) => r.startsWith("write"))).toEqual([]);
    }
    for (const text of [
      "delete from jobs",
      "  delete from jobs",
      "with x as (delete from jobs returning id) select 1",
      "begin; delete from jobs;",
      "explain delete from jobs where id = 1",
      "DELETE FROM jobs",
    ]) {
      expect(looksLikeSql(text)).toBe(true);
      expect(refs(text)).toEqual(["write:jobs"]);
    }
  });

  it("reads statement keywords written in mixed case", () => {
    for (const [text, expected] of [
      ["DELETE from users WHERE id = $1", ["write:users"]],
      ["delete FROM users where id = 1", ["write:users"]],
      ["Delete FROM ONLY users", ["write:users"]],
      ["DELETE from users", ["write:users"]],
      ["WITH x AS (select id from a) DELETE from users", ["write:users", "read:a"]],
      ["with x as (select id from a) delete from users", ["write:users", "read:a"]],
      ["INSERT into jobs (id) VALUES ($1)", ["write:jobs"]],
      ["update jobs SET state = 'x'", ["write:jobs"]],
      ["select a FROM jobs left JOIN queues q Join lanes l", ["read:jobs", "read:queues", "read:lanes"]],
    ] as const) {
      expect(looksLikeSql(text), text).toBe(true);
      expect(refs(text), text).toEqual(expected);
    }
    for (const text of ["what to DELETE from here", "Nothing (yet) to delete FROM Ann"]) {
      expect(looksLikeSql(text), text).toBe(false);
      expect(refs(text), text).toEqual([]);
    }
  });

  it("reads no table from `IS DISTINCT FROM` or the FROM of a function's arguments", () => {
    expect(refs("SELECT a FROM t WHERE role IS NOT DISTINCT FROM other")).toEqual(["read:t"]);
    expect(refs("SELECT extract(epoch FROM created_at), trim(both 'x' FROM name) FROM t")).toEqual([
      "read:t",
    ]);
  });

  it("takes a substitution in quotes for the table, and no name from a part of one", () => {
    const p = placeholder(0);
    for (const q of [`"${p}"`, `\`${p}\``]) {
      const r = scanSql(`CREATE TABLE IF NOT EXISTS ${q} (id int)`);
      expect(r.map((x) => refTarget(x.ref))).toEqual([{ placeholder: 0 }]);
    }
    expect(refTarget(scanSql(`SELECT 1 FROM "app_${p}"`)[0]?.ref ?? "")).toBeNull();
    expect(refs("CREATE TABLE IF NOT EXISTS \\`x")).toEqual([]);
  });

  it("counts lines inside a text", () => {
    expect(lineInText("a\nb\nc", 4)).toBe(2);
  });
});
