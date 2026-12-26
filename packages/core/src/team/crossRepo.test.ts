import type { CrossRepoKey, CrossRepoMatch, EndpointRecord } from "@codeplumb/protocol";
import { describe, expect, it } from "vitest";
import { teamCrossRepoOn } from "../config/team.js";
import { CodePlumbError } from "../errors.js";
import { crossRepoKeys, crossRepoReason, crossRepoText, foldCrossRepo } from "./crossRepo.js";

const rec = (
  side: "serves" | "calls",
  method: EndpointRecord["method"],
  segs: string[],
  extra: Partial<EndpointRecord> = {},
): EndpointRecord => ({ side, method, segs, file_id: "file:a/b:x.ts", symbol_id: null, ...extra });
const match = (over: Partial<CrossRepoMatch> & { repo: string }): CrossRepoMatch => ({
  pr: null,
  role: "calls",
  method: "GET",
  key: 0,
  ...over,
});

describe("teamCrossRepoOn", () => {
  const cfg = (crossRepo?: boolean) =>
    ({
      team: { server: "https://t.example", org: "a", ...(crossRepo === undefined ? {} : { crossRepo }) },
    }) as never;
  it("is on for a linked team unless team.crossRepo is false or CODEPLUMB_CROSS_REPO is off", () => {
    expect(teamCrossRepoOn(cfg(), {})).toBe(true);
    expect(teamCrossRepoOn(cfg(true), {})).toBe(true);
    expect(teamCrossRepoOn(cfg(false), {})).toBe(false);
    for (const v of ["off", "OFF", "false", "no", "0"])
      expect(teamCrossRepoOn(cfg(), { CODEPLUMB_CROSS_REPO: v })).toBe(false);
    expect(teamCrossRepoOn(cfg(), { CODEPLUMB_CROSS_REPO: "on" })).toBe(true);
  });
});

describe("crossRepoKeys", () => {
  it("counts a record as changed by its symbol or by its file", () => {
    const records = [
      rec("serves", "GET", ["z"], { symbol_id: "sym:a/b:x.ts#h", file_id: "file:a/b:x.ts" }),
      rec("serves", "GET", ["a"], { symbol_id: "sym:a/b:y.ts#h", file_id: "file:a/b:y.ts" }),
    ];
    expect(crossRepoKeys(records, new Set(["file:a/b:x.ts"])).keys[0]?.segs).toEqual(["z"]);
    expect(crossRepoKeys(records, new Set(["sym:a/b:x.ts#h"])).keys[0]?.segs).toEqual(["z"]);
  });

  it("is one key per side, method and path with nothing else, changed first, in a fixed order", () => {
    const records = [
      rec("calls", "GET", ["z"]),
      rec("serves", "GET", ["b"], { symbol_id: "sym:a/b:x.ts#other" }),
      rec("serves", "GET", ["a"], { symbol_id: "sym:a/b:x.ts#changed" }),
      rec("serves", "GET", ["a"], { symbol_id: "sym:a/b:x.ts#changed", file_id: "file:a/b:y.ts" }),
    ];
    const { keys } = crossRepoKeys(records, new Set(["sym:a/b:x.ts#changed"]));
    expect(keys).toEqual([
      { side: "serves", method: "GET", segs: ["a"] },
      { side: "serves", method: "GET", segs: ["b"] },
      { side: "calls", method: "GET", segs: ["z"] },
    ]);
    expect(crossRepoKeys([...records].reverse(), new Set(["sym:a/b:x.ts#changed"])).keys).toEqual(keys);
  });

  it("is possible only when every record behind the key is a call with an unread base", () => {
    const { keys, possible } = crossRepoKeys(
      [
        rec("calls", "GET", ["a"], { base_unread: true }),
        rec("calls", "GET", ["a"], { file_id: "file:a/b:y.ts" }),
        rec("calls", "GET", ["b"], { base_unread: true }),
        rec("serves", "GET", ["c"]),
      ],
      new Set(),
    );
    expect(keys.map((k) => `${k.side} ${k.segs.join("/")}`)).toEqual(["serves c", "calls a", "calls b"]);
    expect(possible).toEqual([false, false, true]);
  });

  it("sends at most 200 keys, the changed ones first", () => {
    const records = Array.from({ length: 300 }, (_, i) =>
      rec("serves", "GET", [`p${String(i).padStart(3, "0")}`], { symbol_id: `sym:a/b:x.ts#f${i}` }),
    );
    const { keys } = crossRepoKeys(records, new Set(["sym:a/b:x.ts#f299"]));
    expect(keys).toHaveLength(200);
    expect(keys[0]?.segs).toEqual(["p299"]);
  });
});

describe("foldCrossRepo", () => {
  const keys: CrossRepoKey[] = [
    { side: "serves", method: "GET", segs: ["users", "{}"] },
    { side: "calls", method: "GET", segs: ["items"] },
  ];
  const fold = (matches: CrossRepoMatch[], names = true, possible = [false, false]) =>
    foldCrossRepo(matches, keys, possible, { repo: "acme/api", names });

  it("names each repository once per key, with its main and pull requests, in order", () => {
    expect(
      fold([
        match({ repo: "acme/web", pr: 77 }),
        match({ repo: "acme/web" }),
        match({ repo: "acme/web", pr: 77 }),
        match({ repo: "acme/mobile" }),
      ]),
    ).toEqual([
      {
        role: "calls",
        method: "GET",
        path: "/users/{}",
        possible: false,
        repo: "acme/mobile",
        main: true,
        prs: [],
      },
      {
        role: "calls",
        method: "GET",
        path: "/users/{}",
        possible: false,
        repo: "acme/web",
        main: true,
        prs: [77],
      },
    ]);
  });

  it("drops the asking repository (in any case), a match on the wrong side and a match of an unknown key", () => {
    expect(
      fold([
        match({ repo: "ACME/API" }),
        match({ repo: "acme/web", role: "serves" }),
        match({ repo: "acme/web", key: 5 }),
      ]),
    ).toEqual([]);
  });

  it("words a base_unread match, and a key built from an unread call, as possible; a certain one wins", () => {
    expect(fold([match({ repo: "acme/web", base_unread: true })])[0]?.possible).toBe(true);
    expect(
      fold([match({ repo: "acme/web", base_unread: true }), match({ repo: "acme/web", pr: 3 })])[0],
    ).toMatchObject({ possible: false, main: true, prs: [3] });
    const own = fold([match({ repo: "acme/api2", role: "serves", key: 1, pr: 4 })], true, [false, true]);
    expect(own[0]).toMatchObject({ role: "serves", possible: true });
    // a certain and a possible match for one repository and key collapse to the certain one
    const both = fold([
      match({ repo: "acme/web", base_unread: true }),
      match({ repo: "acme/web", base_unread: true, pr: 8 }),
      match({ repo: "acme/web", pr: 9 }),
    ]);
    expect(both).toHaveLength(1);
    expect(both[0]).toMatchObject({ possible: false, prs: [8, 9] });
  });

  it("keeps a serves line only for a repository with an open pull request on the endpoint", () => {
    expect(fold([match({ repo: "acme/other", role: "serves", key: 1 })])).toEqual([]);
    expect(fold([match({ repo: "acme/other", role: "serves", key: 1, pr: 31 })])).toEqual([
      {
        role: "serves",
        method: "GET",
        path: "/items",
        possible: false,
        repo: "acme/other",
        main: false,
        prs: [31],
      },
    ]);
  });

  it("gives a count and never a name or a number without names", () => {
    const out = fold(
      [
        match({ repo: "acme/web", pr: 77 }),
        match({ repo: "acme/mobile" }),
        match({ repo: "acme/cron", base_unread: true }),
        match({ repo: "acme/other", role: "serves", key: 1 }),
        match({ repo: "acme/other", role: "serves", key: 1, pr: 5 }),
      ],
      false,
    );
    expect(out).toEqual([
      { role: "calls", method: "GET", path: "/users/{}", possible: false, repos: 2 },
      { role: "calls", method: "GET", path: "/users/{}", possible: true, repos: 1 },
      { role: "serves", method: "GET", path: "/items", possible: false, repos: 1 },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/acme|prs|repo"/);
  });
});

describe("crossRepoText", () => {
  it("prints the lines for a terminal and cleans names", () => {
    const lines = crossRepoText([
      {
        role: "calls",
        method: "GET",
        path: "/users/{}",
        possible: false,
        repo: "acme/we`b\u001b[31m",
        main: true,
        prs: [77],
      },
      { role: "serves", method: "*", path: "/x", possible: true, repo: "acme/api", main: false, prs: [3, 4] },
    ]);
    expect(lines).toEqual([
      "Callers in other repositories (1):",
      "- GET /users/{} is called by acme/web [31m. acme/web [31m#77 also changes that call.",
      "",
      "Endpoints changed in other repositories (1):",
      "- ANY /x may be changed by acme/api#3, acme/api#4.",
    ]);
    expect(lines.join("")).not.toContain("\u001b");
    expect(lines.join("")).not.toContain("`");
    expect(crossRepoText([])).toEqual([]);
  });
});

describe("crossRepoReason", () => {
  it("is a fixed phrase for each failure and never the server's message", () => {
    const err = (code: ConstructorParameters<typeof CodePlumbError>[0], status?: number) =>
      new CodePlumbError(code, "secret gct_token", status === undefined ? undefined : { status });
    for (const e of [
      err("team_unauthorized", 401),
      err("team_forbidden", 403),
      err("team_rejected", 404),
      err("team_rejected", 413),
      err("team_rejected", 429),
      err("team_rejected", 502),
      err("team_unreachable"),
      new Error("gct_token"),
    ])
      expect(crossRepoReason(e)).not.toContain("gct_token");
    expect(crossRepoReason(err("team_rejected", 429))).toBe("too many requests (429)");
    expect(crossRepoReason(err("team_rejected", 413))).toBe("the request was too large (413)");
  });
});
