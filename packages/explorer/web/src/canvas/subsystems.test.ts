// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { GraphEdge, GraphNode } from "../api.ts";
import { subsystemInput, wantsSubsystems } from "./subsystemInput.ts";
import {
  affectedWorkspaces,
  applySubsystems,
  CLUSTER_PREFIX,
  nameFamilies,
  planSubsystems,
  thinLinks,
} from "./subsystems.ts";

const ws = (name: string, dir: string, functions: number, parent?: string): GraphNode => ({
  id: `ws:${parent ? `${parent}:` : ""}${name}`,
  kind: "workspace",
  label: name,
  size: 1,
  path: dir,
  stats: { functions, files: Math.max(1, Math.round(functions / 4)) },
  ...(parent ? { parent } : {}),
});
const edge = (src: string, dst: string, weight = 1, kind = "imports"): GraphEdge => ({
  id: `${src}|${kind}|${dst}`,
  src,
  dst,
  kind,
  weight,
  confidence: "high",
});

/** A synthetic monorepo shaped like a scheduling app: apps, core packages and a store of 20 integrations. */
function monorepo(): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [
    ws("web", "apps/web", 1500),
    ws("api", "apps/api", 1300),
    ws("lib", "packages/lib", 600),
    ws("db", "packages/db", 30),
    ws("ui", "packages/ui", 250),
    ws("config", "packages/config", 2),
    ws("tsconfig", "packages/tsconfig", 0),
    ws("store", "packages/store", 160),
  ];
  const apps = [
    ["googlecalendar", 50],
    ["larkcalendar", 27],
    ["zohocalendar", 18],
    ["applecalendar", 3],
    ["zoomvideo", 7],
    ["dailyvideo", 17],
    ["jitsivideo", 2],
    ["stripepayment", 58],
    ["paypal", 32],
    ["salesforce", 75],
    ["hubspot", 32],
    ["ga4", 2],
    ["gtm", 2],
    ["plausible", 2],
    ["signal", 0],
    ["discord", 0],
  ] as const;
  for (const [name, fn] of apps) nodes.push(ws(name, `packages/store/${name}`, fn));
  const edges: GraphEdge[] = [
    edge("ws:web", "ws:lib", 900),
    edge("ws:web", "ws:ui", 300),
    edge("ws:api", "ws:lib", 500),
    edge("ws:lib", "ws:db", 200),
    edge("ws:ui", "ws:lib", 20),
    edge("ws:web", "ws:store", 40),
  ];
  for (const [name] of apps) {
    edges.push(edge("ws:store", `ws:${name}`, 3));
    edges.push(edge(`ws:${name}`, "ws:lib", 5));
  }
  edges.push(edge("ws:web", "ws:stripepayment", 4));
  return { nodes, edges };
}

describe("nameFamilies", () => {
  it("groups names by their longest shared ending, at least three per family", () => {
    const fam = nameFamilies(
      new Map([
        ["a", "googlecalendar"],
        ["b", "larkcalendar"],
        ["c", "zohocalendar"],
        ["d", "zoomvideo"],
        ["e", "dailyvideo"],
        ["f", "jitsivideo"],
        ["g", "paypal"],
        ["h", "zoom"],
      ]),
    );
    expect(fam.get("calendar")).toEqual(["a", "b", "c"]);
    expect(fam.get("video")).toEqual(["d", "e", "f"]);
    expect(fam.size).toBe(2);
  });

  it("is deterministic whatever the input order", () => {
    const names: [string, string][] = [
      ["x", "acrm"],
      ["y", "bcrm"],
      ["z", "ccrm"],
    ];
    const a = nameFamilies(new Map(names));
    const b = nameFamilies(new Map([...names].reverse()));
    expect([...a]).toEqual([...b]);
    expect(a.size).toBe(0); // "crm" is shorter than the 4-letter minimum
  });
});

describe("planSubsystems on a monorepo", () => {
  it("groups by folder and splits the big folder into families, small and the rest", () => {
    const { nodes } = monorepo();
    expect(wantsSubsystems(nodes)).toBe(true);
    const plan = planSubsystems(nodes);
    const store = plan.subsystems.find((s) => s.dir === "packages/store");
    expect(store?.members).toHaveLength(16);
    const names = Object.fromEntries((store?.clusters ?? []).map((c) => [c.name, c.members.length]));
    expect(names).toEqual({ calendar: 4, video: 3, small: 5 });
    // packages/ has 6 workspaces: below the split threshold, every one stays a box.
    expect(plan.subsystems.find((s) => s.dir === "packages")?.clusters).toEqual([]);
    // One color per subsystem; the biggest subsystem gets the first color.
    expect(plan.colorRank.get("ws:googlecalendar")).toBe(0);
    expect(plan.colorRank.get(`${CLUSTER_PREFIX}packages/store#video`)).toBe(0);
    expect(plan.colorRank.get("ws:lib")).toBe(plan.colorRank.get("ws:ui"));
    expect(plan.colorRank.get("ws:lib")).not.toBe(plan.colorRank.get("ws:web"));
  });

  it("draws collapsed clusters as one box and merges their links", () => {
    const { nodes, edges } = monorepo();
    const out = applySubsystems(nodes, edges, new Set());
    const boxes = out.nodes.filter((n) => n.kind === "workspace");
    const calendar = boxes.find((n) => n.id === `${CLUSTER_PREFIX}packages/store#calendar`);
    expect(calendar?.label).toBe("calendar ×4");
    expect(calendar?.stats?.functions).toBe(50 + 27 + 18 + 3);
    expect(calendar?.parent).toBe("subsystem:packages/store");
    expect(boxes.some((n) => n.id === "ws:googlecalendar")).toBe(false);
    // The four calendar -> lib links become one link of weight 20.
    const bus = out.edges.find((e) => e.src === calendar?.id && e.dst === "ws:lib");
    expect(bus?.weight).toBe(20);
    expect(out.edges.filter((e) => e.src === calendar?.id && e.dst === "ws:lib")).toHaveLength(1);
    // Containers: one per folder with at least two boxes.
    expect(
      out.nodes
        .filter((n) => n.kind === "repo")
        .map((n) => n.id)
        .sort(),
    ).toEqual(["subsystem:apps", "subsystem:packages", "subsystem:packages/store"]);
  });

  it("draws an expanded cluster as its members", () => {
    const { nodes, edges } = monorepo();
    const id = `${CLUSTER_PREFIX}packages/store#calendar`;
    const out = applySubsystems(nodes, edges, new Set([id]));
    const ids = out.nodes.map((n) => n.id);
    expect(ids).not.toContain(id);
    expect(ids).toContain("ws:googlecalendar");
    expect(out.nodes.find((n) => n.id === "ws:googlecalendar")?.parent).toBe("subsystem:packages/store");
  });

  it("drops the contents of collapsed members and lifts their links", () => {
    const { nodes, edges } = monorepo();
    const withDirs = [
      ...nodes,
      { id: "dir:zoomvideo/src", kind: "directory", label: "src", size: 1, parent: "ws:zoomvideo" },
      { id: "dir:lib/src", kind: "directory", label: "src", size: 1, parent: "ws:lib" },
    ];
    const out = applySubsystems(withDirs, [...edges, edge("dir:zoomvideo/src", "dir:lib/src", 7)], new Set());
    expect(out.nodes.some((n) => n.id === "dir:zoomvideo/src")).toBe(false);
    expect(out.nodes.some((n) => n.id === "dir:lib/src")).toBe(true);
    const lifted = out.edges.find(
      (e) => e.src === `${CLUSTER_PREFIX}packages/store#video` && e.dst === "dir:lib/src",
    );
    expect(lifted?.weight).toBe(7);
  });
});

describe("planSubsystems on several repos", () => {
  function multi(): GraphNode[] {
    const nodes: GraphNode[] = [
      { id: "repo:shop", kind: "repo", label: "shop", size: 1 },
      { id: "repo:plugins", kind: "repo", label: "plugins", size: 1 },
      ws("web", "apps/web", 800, "repo:shop"),
      ws("core", "packages/core", 300, "repo:shop"),
    ];
    // 13 plugins in one folder: more than fit, so the folder is split.
    for (const name of [
      "slackrelay",
      "teamsrelay",
      "discordrelay",
      "alpha",
      "beta",
      "gamma",
      "delta",
      "eps",
      "zeta",
    ])
      nodes.push(ws(name, `plugins/${name}`, 20, "repo:plugins"));
    for (const name of ["one", "two", "three", "four"])
      nodes.push(ws(name, `plugins/${name}`, 1, "repo:plugins"));
    return nodes;
  }

  it("keeps the repos as the containers and clusters inside them", () => {
    const nodes = multi();
    expect(wantsSubsystems(nodes)).toBe(true);
    const out = applySubsystems(nodes, [], new Set());
    // No subsystem containers: the repo nodes are the only containers.
    expect(
      out.nodes
        .filter((n) => n.kind === "repo")
        .map((n) => n.id)
        .sort(),
    ).toEqual(["repo:plugins", "repo:shop"]);
    const relays = out.nodes.find((n) => n.id === `${CLUSTER_PREFIX}repo:plugins:plugins#relay`);
    expect(relays?.label).toBe("relay ×3");
    expect(relays?.parent).toBe("repo:plugins");
    expect(out.nodes.find((n) => n.id === "ws:repo:shop:web")?.parent).toBe("repo:shop");
  });

  it("finds the root workspace below a repo for the blast radius", () => {
    const nodes = multi();
    const edges = [
      edge("ws:repo:shop:web", "ws:repo:shop:core"),
      edge("ws:repo:plugins:alpha", "ws:repo:shop:core"),
    ];
    const set = affectedWorkspaces(nodes, edges, "ws:repo:shop:core");
    expect([...(set ?? [])].sort()).toEqual([
      "ws:repo:plugins:alpha",
      "ws:repo:shop:core",
      "ws:repo:shop:web",
    ]);
  });

  it("leaves the Repos level (repo boxes, no workspaces) alone", () => {
    const nodes: GraphNode[] = [
      { id: "repo:a", kind: "repo", label: "a", size: 1 },
      { id: "repo:b", kind: "repo", label: "b", size: 1 },
    ];
    expect(wantsSubsystems(nodes)).toBe(false);
  });
});

describe("affectedWorkspaces", () => {
  const nodes = [ws("a", "a", 1), ws("b", "b", 1), ws("c", "c", 1), ws("d", "d", 1)];
  // a -> b -> c, d -> c; c imports nothing.
  const edges = [edge("ws:a", "ws:b"), edge("ws:b", "ws:c"), edge("ws:d", "ws:c")];

  it("limits the reach by hops", () => {
    expect([...(affectedWorkspaces(nodes, edges, "ws:c", false, 1) ?? [])].sort()).toEqual([
      "ws:b",
      "ws:c",
      "ws:d",
    ]);
    expect([...(affectedWorkspaces(nodes, edges, "ws:c", false, 0) ?? [])].sort()).toEqual([
      "ws:a",
      "ws:b",
      "ws:c",
      "ws:d",
    ]);
  });

  it("starts from the workspace of a nested node and ignores declared-only links unless asked", () => {
    const withFile = [...nodes, { id: "file:b/x.ts", kind: "file", label: "x.ts", size: 1, parent: "ws:b" }];
    const decl = [...edges, edge("ws:d", "ws:b", 1, "depends_on")];
    expect([...(affectedWorkspaces(withFile, decl, "file:b/x.ts", false, 1) ?? [])].sort()).toEqual([
      "ws:a",
      "ws:b",
    ]);
    expect([...(affectedWorkspaces(withFile, decl, "file:b/x.ts", true, 1) ?? [])].sort()).toEqual([
      "ws:a",
      "ws:b",
      "ws:d",
    ]);
  });

  it("returns null for a node that is not on the map", () => {
    expect(affectedWorkspaces(nodes, edges, "ws:nope")).toBeNull();
  });
});

describe("thinLinks", () => {
  it("keeps each box's heaviest outgoing links and every target's heaviest incoming one", () => {
    const nodes = ["a", "b", "c", "d", "e"].map((n) => ws(n, n, 1));
    const edges = [
      edge("ws:a", "ws:b", 10),
      edge("ws:a", "ws:c", 9),
      edge("ws:a", "ws:d", 8),
      edge("ws:a", "ws:e", 1),
      edge("ws:b", "ws:c", 5),
    ];
    const out = thinLinks(nodes, edges, 2);
    const kept = out.edges.map((e) => `${e.src}>${e.dst}`).sort();
    // a>d and a>e are a's 3rd and 4th, but they are the only links into d and e.
    expect(kept).toEqual(["ws:a>ws:b", "ws:a>ws:c", "ws:a>ws:d", "ws:a>ws:e", "ws:b>ws:c"]);
    const out1 = thinLinks(nodes, [...edges, edge("ws:c", "ws:d", 20)], 1);
    expect(out1.edges.map((e) => `${e.src}>${e.dst}`)).not.toContain("ws:a>ws:d");
    expect(out1.pairs).toBe(6);
  });
});

describe("subsystemInput", () => {
  it("passes a small map through unchanged", () => {
    const nodes = [ws("a", "packages/a", 10), ws("b", "packages/b", 10)];
    const edges = [edge("ws:a", "ws:b")];
    const out = subsystemInput(nodes, edges, {
      on: true,
      subsystems: true,
      expanded: new Set(),
      affectedOf: null,
      declared: false,
      allLinks: false,
      hops: 1,
    });
    expect(out.nodes).toBe(nodes);
    expect(out.edges).toBe(edges);
    expect(out.colorRank).toBeNull();
  });

  it("filters to the blast radius before clustering, with the plan of the whole map", () => {
    const { nodes, edges } = monorepo();
    const out = subsystemInput(nodes, edges, {
      on: true,
      subsystems: true,
      expanded: new Set(),
      affectedOf: "ws:stripepayment",
      declared: false,
      allLinks: false,
      hops: 1,
    });
    expect(out.affected?.sort()).toEqual(["ws:store", "ws:stripepayment", "ws:web"]);
    expect(
      out.nodes
        .filter((n) => n.kind === "workspace")
        .map((n) => n.id)
        .sort(),
    ).toEqual(["ws:store", "ws:stripepayment", "ws:web"]);
  });
});
