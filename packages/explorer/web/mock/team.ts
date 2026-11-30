// Mock Team layer: `#/project-map?scenario=team` serves three open pull requests by two invented people (ines and
// tomas) on the mock's synthetic pnpm-turbo-like map; `scenario=team-sessions` adds two agent sessions of ines, 5 and 45
// minutes before the pull. Titles, numbers and names are made up for the mock. Without the scenario the mock answers
// like a repo with no team cache (`available: false`), so every other mock view is unchanged.
import type { TeamChangeSet, TeamCollision, TeamLayerData } from "../src/api.ts";

type Tier = TeamChangeSet["radius"][number]["tier"];

const symbolId = (path: string, name: string) => `sym:pnpm-turbo:${path}#${name}`;
const fileId = (path: string) => `file:pnpm-turbo:${path}`;

const ROUTER_FILE = fileId("apps/api/src/router.ts");
const QUERIES_FILE = fileId("packages/db/src/queries.ts");
const SLUG_FILE = fileId("packages/utils/src/slug.ts");
const DATE_FILE = fileId("packages/utils/src/date.ts");
const BUTTON_FILE = fileId("packages/ui/src/button.tsx");
const CARD_FILE = fileId("packages/ui/src/card.tsx");

const createRouter = symbolId("apps/api/src/router.ts", "createRouter");
const listPosts = symbolId("packages/db/src/queries.ts", "listPosts");
const slugify = symbolId("packages/utils/src/slug.ts", "slugify");
const formatDate = symbolId("packages/utils/src/date.ts", "formatRelativeDate");
const button = symbolId("packages/ui/src/button.tsx", "Button");
const card = symbolId("packages/ui/src/card.tsx", "Card");
const postList = symbolId("apps/web/src/components/PostList.tsx", "PostList");
const debounce = symbolId("apps/web/src/hooks/useDebounce.ts", "useDebounce");

const at = (id: string, hop: number, tier: Tier, via_hub = false) => ({ id, hop, tier, via_hub });

/** `count` more users that the mock map does not draw (route components), so the counts look like a real repo's. */
function routeUsers(tag: string, count: number, hop: number, tier: Tier, throughHub = 0) {
  return Array.from({ length: count }, (_, k) =>
    at(symbolId(`apps/web/src/routes/${tag}${k}.tsx`, `Page${tag}${k}`), hop, tier, k < throughHub),
  );
}

const byHopThenId = (a: { hop: number; id: string }, b: { hop: number; id: string }) =>
  a.hop - b.hop || (a.id < b.id ? -1 : 1);

/** When the mock's cache was pulled: ages of the mock's sessions are worked out against it. */
const GENERATED_AT = "2026-11-25T14:00:00.000Z";

function build(
  set: Omit<TeamChangeSet, "radius_total" | "nodes_total" | "radius" | "kind" | "updated_at"> & {
    radius: TeamChangeSet["radius"];
    updated_at?: string;
  },
): TeamChangeSet {
  const radius = [...set.radius].sort(byHopThenId);
  return {
    kind: set.source,
    updated_at: "2026-11-24T10:00:00.000Z",
    ...set,
    nodes: [...set.nodes].sort(),
    radius,
    nodes_total: set.nodes.length,
    radius_total: radius.length,
  };
}

const SETS: TeamChangeSet[] = [
  build({
    id: "cs:pr:acme/pnpm-turbo#214",
    source: "pr",
    state: "in_review",
    owner: "tomas",
    head_ref: "feat/post-pages",
    title: "Cap listPosts to one page of rows",
    pr: 214,
    nodes: [ROUTER_FILE, createRouter, QUERIES_FILE, listPosts],
    radius: [
      at(postList, 1, "direct"),
      at(debounce, 1, "direct"),
      ...routeUsers("a", 2, 1, "direct"),
      // Card is the one hop-3 entry that is not through a hub, so the hop-4 hub entry below can be named after it.
      at(card, 3, "potential"),
      // Button is reached through a hub too, but two entries sit one hop nearer, so its hub is not named.
      at(button, 3, "potential", true),
      ...routeUsers("b", 5, 2, "potential"),
      at(formatDate, 4, "reachable"),
      at(slugify, 4, "reachable", true),
      ...routeUsers("c", 10, 4, "reachable", 3).map((r, k) => ({ ...r, hop: 4 + (k % 3) })),
    ],
    map_nodes: ["ws:@acme/api", "ws:@acme/db"],
    direct_uses: [
      { id: postList, changed: [createRouter].sort() },
      { id: debounce, changed: [listPosts] },
    ].sort((a, b) => (a.id < b.id ? -1 : 1)),
  }),
  build({
    id: "cs:pr:acme/pnpm-turbo#221",
    source: "pr",
    state: "in_review",
    owner: "ines",
    head_ref: "feat/slug-utils",
    title: "Fold the web slug copy into utils",
    pr: 221,
    nodes: [SLUG_FILE, slugify, DATE_FILE, formatDate],
    radius: [
      at(postList, 1, "direct"),
      at(createRouter, 1, "direct"),
      ...routeUsers("d", 3, 1, "direct"),
      at(button, 2, "potential"),
      ...routeUsers("e", 8, 2, "potential"),
      ...routeUsers("f", 14, 4, "reachable", 4).map((r, k) => ({ ...r, hop: 4 + (k % 3) })),
    ],
    map_nodes: ["ws:@acme/utils"],
    direct_uses: [
      { id: createRouter, changed: [slugify] },
      { id: postList, changed: [formatDate] },
    ].sort((a, b) => (a.id < b.id ? -1 : 1)),
  }),
  build({
    id: "cs:pr:acme/pnpm-turbo#226",
    source: "pr",
    state: "proposed",
    owner: "ines",
    head_ref: "feat/button-busy",
    title: "Show a busy state on Button while saving",
    pr: 226,
    nodes: [BUTTON_FILE, button, CARD_FILE, card],
    radius: [
      at(postList, 1, "direct"),
      ...routeUsers("g", 2, 1, "direct"),
      at(debounce, 2, "potential"),
      ...routeUsers("h", 5, 2, "potential"),
      ...routeUsers("i", 18, 4, "reachable", 5).map((r, k) => ({ ...r, hop: 4 + (k % 3) })),
    ],
    map_nodes: ["ws:@acme/ui"],
    direct_uses: [{ id: postList, changed: [button, card].sort() }],
  }),
];

/** Two agent sessions of ines on one branch: one updated 5 minutes before the cache was pulled, one 45 minutes before. */
const SESSIONS: TeamChangeSet[] = [
  build({
    id: "cs:session:acme/pnpm-turbo:0123456789ab",
    source: "session",
    state: "in_progress",
    owner: "ines",
    head_ref: "feat/post-cache",
    nodes: [listPosts, DATE_FILE, formatDate],
    radius: [at(postList, 1, "direct"), at(createRouter, 1, "direct"), at(debounce, 2, "potential")],
    map_nodes: ["ws:@acme/db", "ws:@acme/utils"],
    direct_uses: [{ id: postList, changed: [formatDate] }],
    updated_at: "2026-11-25T13:55:00.000Z",
  }),
  build({
    id: "cs:session:acme/pnpm-turbo:ba9876543210",
    source: "session",
    state: "in_progress",
    owner: "ines",
    head_ref: "feat/post-cache",
    nodes: [formatDate],
    radius: [at(postList, 1, "direct")],
    map_nodes: ["ws:@acme/utils"],
    direct_uses: [{ id: postList, changed: [formatDate] }],
    updated_at: "2026-11-25T13:15:00.000Z",
  }),
];

// The mock's collisions, as the explorer's server computes them from these change sets (no changed node is shared, so
// none is `direct`): each pair has a changed node of one in the other's radius at hop 1 to 3 (`potential`).
const COLLISIONS: TeamCollision[] = [
  {
    a: "cs:pr:acme/pnpm-turbo#214",
    b: "cs:pr:acme/pnpm-turbo#221",
    tier: "potential",
    nodes: [createRouter],
    names: ["createRouter"],
    nodes_total: 1,
    // Each one's changed node is in the other's radius (createRouter, formatDate), so neither is upstream: the smaller
    // radius (18 entries not through a hub, against 24) lands first.
    land_first: "cs:pr:acme/pnpm-turbo#214",
    land_first_reason: "smaller_radius",
  },
  {
    a: "cs:pr:acme/pnpm-turbo#214",
    b: "cs:pr:acme/pnpm-turbo#226",
    tier: "potential",
    nodes: [card],
    names: ["Card"],
    nodes_total: 1,
    // #226 changes Card, which #214's radius holds: #226 uses #214's code, so #214 is upstream.
    land_first: "cs:pr:acme/pnpm-turbo#214",
    land_first_reason: "upstream",
  },
  {
    a: "cs:pr:acme/pnpm-turbo#221",
    b: "cs:pr:acme/pnpm-turbo#226",
    tier: "potential",
    nodes: [button],
    names: ["Button"],
    nodes_total: 1,
    // Both pull requests are ines's.
    own: true,
    // #226 changes Button, which #221's radius holds: #221 is upstream.
    land_first: "cs:pr:acme/pnpm-turbo#221",
    land_first_reason: "upstream",
  },
];

/** `/api/team/layer` for the mock: the three pull requests with `scenario=team` (and the two sessions with `team-sessions`), else no cache. */
export function mockTeamLayer(scenario: string | null): TeamLayerData {
  if (scenario !== "team" && scenario !== "team-sessions")
    return { available: false, age_s: null, generated_at: null, change_sets: [], collisions: [], people: [] };
  const all = scenario === "team-sessions" ? [...SETS, ...SESSIONS] : SETS;
  return {
    available: true,
    age_s: 12 * 60,
    generated_at: GENERATED_AT,
    change_sets: all,
    collisions: COLLISIONS,
    people: [...new Set(all.map((c) => c.owner))].sort(),
  };
}
