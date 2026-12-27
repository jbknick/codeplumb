import type { CrossRepoKey, CrossRepoMatch, EndpointRecord } from "@codeplumb/protocol";
import { describe, expect, it } from "vitest";
import {
  CROSS_REPO_OFF_VALUES,
  CROSS_REPO_ON_VALUES,
  crossRepoEnvSwitch,
  teamCrossRepoOn,
} from "../config/team.js";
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
    for (const v of ["off", "OFF", "false", "no", "n", "0", "disable", "Disabled", "none", "  off  "])
      expect(teamCrossRepoOn(cfg(), { CODEPLUMB_CROSS_REPO: v })).toBe(false);
    expect(teamCrossRepoOn(cfg(), { CODEPLUMB_CROSS_REPO: "on" })).toBe(true);
    expect(teamCrossRepoOn(cfg(), { CODEPLUMB_CROSS_REPO: "maybe" })).toBe(true);
  });
});

describe("crossRepoEnvSwitch", () => {
  const off = ["off", "false", "no", "n", "0", "disable", "disabled", "none"];
  const on = ["on", "true", "yes", "y", "1", "enable", "enabled"];
  it.each([
    ...off.map((v) => [v, "off"]),
    ...on.map((v) => [v, "on"]),
    ["", "on"],
    ["maybe", "unknown"],
    ["2", "unknown"],
    ["offf", "unknown"],
  ])("reads %j as %s, in any case and trimmed", (value, want) => {
    expect(crossRepoEnvSwitch(value)).toBe(want);
    expect(crossRepoEnvSwitch(` ${value?.toUpperCase()}\t`)).toBe(want);
  });
  it("reads an unset value as on, and the exported lists are the ones above", () => {
    expect(crossRepoEnvSwitch(undefined)).toBe("on");
    expect([...CROSS_REPO_OFF_VALUES]).toEqual(off);
    expect([...CROSS_REPO_ON_VALUES]).toEqual(on);
  });
});

describe("crossRepoKeys", () => {
  const X = "sym:a/b:x.ts#";
  const FILE = "file:a/b:x.ts";
  const keysOf = (records: EndpointRecord[], changed: string[]) =>
    crossRepoKeys(records, new Set(changed)).keys.map((k) => `${k.side} ${k.method} /${k.segs.join("/")}`);

  it("gives no key for an unchanged route in a touched file", () => {
    const records = [
      rec("serves", "GET", ["old"], { symbol_id: `${X}oldHandler`, file_id: FILE }),
      rec("serves", "GET", ["new"], { symbol_id: `${X}newHandler`, file_id: FILE }),
    ];
    // the file is touched, but only newHandler changed
    expect(keysOf(records, [FILE, `${X}newHandler`])).toEqual(["serves GET /new"]);
    expect(keysOf(records, [FILE])).toEqual([]);
  });

  it("gives a key for an altered handler and for an added route (its handler symbol is in the changed nodes)", () => {
    const altered = rec("serves", "POST", ["posts"], { symbol_id: `${X}create`, file_id: FILE });
    const added = rec("serves", "GET", ["fresh"], { symbol_id: `${X}fresh`, file_id: FILE });
    expect(keysOf([altered, added], [`${X}create`, `${X}fresh`])).toEqual([
      "serves GET /fresh",
      "serves POST /posts",
    ]);
  });

  it("counts a call by its calling symbol, and a record with no symbol by its file", () => {
    const call = rec("calls", "GET", ["a"], { symbol_id: `${X}caller`, file_id: FILE });
    const moduleLevel = rec("calls", "GET", ["b"], { symbol_id: null, file_id: FILE });
    const other = rec("calls", "GET", ["c"], { symbol_id: null, file_id: "file:a/b:y.ts" });
    expect(keysOf([call, moduleLevel, other], [`${X}caller`])).toEqual(["calls GET /a"]);
    expect(keysOf([call, moduleLevel, other], [FILE])).toEqual(["calls GET /b"]);
    // a file id does not stand for a record that has a symbol
    expect(keysOf([call], [FILE])).toEqual([]);
  });

  it("is one key per side, method and path with nothing else, in a fixed order", () => {
    const changed = [`${X}a`, `${X}b`, `${X}z`];
    const records = [
      rec("calls", "GET", ["z"], { symbol_id: `${X}z` }),
      rec("serves", "GET", ["b"], { symbol_id: `${X}b` }),
      rec("serves", "GET", ["a"], { symbol_id: `${X}a` }),
      rec("serves", "GET", ["a"], { symbol_id: `${X}a`, file_id: "file:a/b:y.ts" }),
    ];
    const { keys } = crossRepoKeys(records, new Set(changed));
    expect(keys).toEqual([
      { side: "serves", method: "GET", segs: ["a"] },
      { side: "serves", method: "GET", segs: ["b"] },
      { side: "calls", method: "GET", segs: ["z"] },
    ]);
    expect(crossRepoKeys([...records].reverse(), new Set(changed)).keys).toEqual(keys);
  });

  it("is possible only when every changed record behind the key is a call with an unread base", () => {
    const { keys, possible } = crossRepoKeys(
      [
        rec("calls", "GET", ["a"], { base_unread: true }),
        rec("calls", "GET", ["a"], { file_id: "file:a/b:y.ts" }),
        rec("calls", "GET", ["b"], { base_unread: true }),
        rec("serves", "GET", ["c"]),
      ],
      new Set(["file:a/b:x.ts", "file:a/b:y.ts"]),
    );
    expect(keys.map((k) => `${k.side} ${k.segs.join("/")}`)).toEqual(["serves c", "calls a", "calls b"]);
    expect(possible).toEqual([false, false, true]);
  });

  describe("with the base of the change", () => {
    const sym = (n: string) => `${X}${n}`;
    const base = [
      rec("serves", "GET", ["posts", "{}"], { symbol_id: sym("show") }),
      rec("serves", "GET", ["gone"], { symbol_id: sym("gone") }),
      rec("serves", "GET", ["moved"], { symbol_id: sym("moved"), file_id: "file:a/b:y.ts" }),
    ];
    const head = [
      rec("serves", "GET", ["articles", "{}"], { symbol_id: sym("show"), file_id: FILE }),
      rec("serves", "GET", ["unchanged"], { symbol_id: sym("same"), file_id: FILE }),
    ];
    const served = [
      ...head,
      rec("serves", "GET", ["moved"], { symbol_id: sym("moved"), file_id: "file:a/b:z.ts" }),
    ];
    const run = (sides?: { base: EndpointRecord[]; served: EndpointRecord[] }) =>
      crossRepoKeys(head, new Set([FILE]), sides);
    const text = (k: CrossRepoKey) => `${k.method} /${k.segs.join("/")}`;

    it("without sides gives today's keys and no removed key", () => {
      const out = run();
      expect(out.removed).toEqual(out.keys.map(() => false));
      // the handlers are named and none is in `changed`, so nothing counts as changed
      expect(out.keys).toEqual([]);
    });

    it("marks a base serves key no served record has as removed, first; a base key still served elsewhere is not removed", () => {
      const out = run({ base, served });
      expect(out.keys.map(text)).toEqual([
        "GET /gone",
        "GET /posts/{}",
        "GET /articles/{}",
        "GET /unchanged",
      ]);
      expect(out.removed).toEqual([true, true, false, false]);
      expect(out.possible).toEqual([false, false, false, false]);
    });

    it("sends a head key missing from the base even when its symbol is unchanged", () => {
      const out = crossRepoKeys(head, new Set<string>(), { base, served });
      expect(out.keys.map(text)).toContain("GET /unchanged");
      expect(out.keys.map(text)).toContain("GET /articles/{}");
    });

    it("has no removed key when a head key is in the base and unchanged", () => {
      const same = [rec("serves", "GET", ["unchanged"], { symbol_id: sym("same") })];
      const out = crossRepoKeys(same, new Set<string>(), { base: same, served: same });
      expect(out).toEqual({ keys: [], possible: [], removed: [] });
    });
  });

  describe("removal is judged by subsumption, as a team server matches", () => {
    const REMOVED = (baseRecs: EndpointRecord[], servedRecs: EndpointRecord[]) =>
      crossRepoKeys([], new Set<string>(), { base: baseRecs, served: servedRecs }).keys.map(
        (k) => `${k.method} /${k.segs.join("/")}`,
      );
    const r = (method: EndpointRecord["method"], segs: string[]) => rec("serves", method, segs);
    it.each([
      ["GET to any method", [r("GET", ["posts", "{}"])], [r("*", ["posts", "{}"])], []],
      ["a literal to a parameter", [r("GET", ["posts", "me"])], [r("GET", ["posts", "{}"])], []],
      ["any method to GET", [r("*", ["posts", "{}"])], [r("GET", ["posts", "{}"])], []],
      ["a real removal", [r("GET", ["posts", "{}"])], [r("GET", ["other"])], ["GET /posts/{}"]],
      ["a different method", [r("GET", ["posts"])], [r("POST", ["posts"])], ["GET /posts"]],
      [
        "a parameter replaced by one literal",
        [r("GET", ["posts", "{}"])],
        [r("GET", ["posts", "me"])],
        ["GET /posts/{}"],
      ],
      ["a different length", [r("GET", ["posts", "{}"])], [r("GET", ["posts"])], ["GET /posts/{}"]],
    ])("%s", (_name, baseRecs, servedRecs, expected) => {
      expect(REMOVED(baseRecs, servedRecs)).toEqual(expected);
    });
  });

  it("sends at most 200 keys", () => {
    const records = Array.from({ length: 300 }, (_, i) =>
      rec("serves", "GET", [`p${String(i).padStart(3, "0")}`], { symbol_id: `${X}f${i}` }),
    );
    const { keys } = crossRepoKeys(records, new Set(records.map((r) => r.symbol_id as string)));
    expect(keys).toHaveLength(200);
  });

  it("keeps room for changed keys when removed keys could fill the limit", () => {
    const many = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) =>
        rec("serves", "GET", [`${prefix}${String(i).padStart(3, "0")}`], { symbol_id: `${X}${prefix}${i}` }),
      );
    const ask = (removed: number, changed: number) => {
      const head = many("new", changed);
      const out = crossRepoKeys(head, new Set(head.map((r) => r.symbol_id as string)), {
        base: many("old", removed),
        served: head,
      });
      const gone = out.removed.filter(Boolean).length;
      // removed keys stay first
      expect(out.removed).toEqual(out.keys.map((_, i) => i < gone));
      return [gone, out.keys.length - gone];
    };
    expect(ask(300, 10)).toEqual([190, 10]);
    expect(ask(300, 300)).toEqual([150, 50]); // a quarter of the limit is reserved
    expect(ask(20, 300)).toEqual([20, 180]); // slots the removed keys leave go to the changed ones
    expect(ask(300, 0)).toEqual([200, 0]);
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

  it("marks the findings of a removed key, named and counted, and no others", () => {
    const removed = [true, false];
    const named = foldCrossRepo(
      [match({ repo: "acme/web" }), match({ repo: "acme/other", role: "serves", key: 1, pr: 5 })],
      keys,
      [false, false],
      { repo: "acme/api", names: true },
      removed,
    );
    expect(named[0]).toMatchObject({ role: "calls", removed: true, repo: "acme/web" });
    expect(named[1]).toMatchObject({ role: "serves" });
    expect(named[1]).not.toHaveProperty("removed");
    const counted = foldCrossRepo(
      [match({ repo: "acme/web" }), match({ repo: "acme/cron", base_unread: true })],
      keys,
      [false, false],
      { repo: "acme/api", names: false },
      removed,
    );
    expect(counted).toEqual([
      { role: "calls", method: "GET", path: "/users/{}", possible: false, repos: 1, removed: true },
      { role: "calls", method: "GET", path: "/users/{}", possible: true, repos: 1, removed: true },
    ]);
    expect(fold([match({ repo: "acme/web" })])[0]).not.toHaveProperty("removed");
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

describe("crossRepoText for a removed endpoint", () => {
  const base = { role: "calls", method: "GET", path: "/users/{}", removed: true, possible: false } as const;
  it("prints each removed sentence", () => {
    const text = (f: Parameters<typeof crossRepoText>[0][number]) => crossRepoText([f])[1];
    expect(text({ ...base, repo: "acme/web", main: true, prs: [] })).toBe(
      "- GET /users/{} is removed here and is called by acme/web.",
    );
    expect(text({ ...base, repo: "acme/web", main: true, prs: [77] })).toBe(
      "- GET /users/{} is removed here and is called by acme/web. acme/web#77 also changes that call.",
    );
    expect(text({ ...base, repo: "acme/web", main: true, prs: [77, 78] })).toBe(
      "- GET /users/{} is removed here and is called by acme/web. acme/web#77, acme/web#78 also change that call.",
    );
    expect(text({ ...base, repo: "acme/web", main: false, prs: [77] })).toBe(
      "- GET /users/{} is removed here and is called by acme/web#77.",
    );
    expect(text({ ...base, possible: true, repo: "acme/web", main: true, prs: [] })).toBe(
      "- GET /users/{} is removed here and may be called by acme/web.",
    );
    expect(text({ ...base, repos: 2 })).toBe(
      "- GET /users/{} is removed here and is called from 2 other repositories.",
    );
    expect(text({ ...base, possible: true, repos: 1 })).toBe(
      "- GET /users/{} is removed here and may be called from 1 other repository.",
    );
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
