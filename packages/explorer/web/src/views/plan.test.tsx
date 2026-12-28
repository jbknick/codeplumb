// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EstimateDetail } from "../api.ts";
import { StoreProvider } from "../store.tsx";
import { installMockFetch } from "../testUtils.tsx";
import { estimateStore } from "./estimateStore.ts";
import { PlanLayerToggle } from "./PlanLayerToggle.tsx";
import { PlanPanel } from "./PlanPanel.tsx";
import { confidenceStep, planTiles, TOO_MANY, viewFilters } from "./planModel.ts";

const PLAN = "plan:file:docs/cache.md";
const SLUG = "packages/utils/src/slug.ts";
const FILE = `file:r:${SLUG}`;
const SLUGIFY = `sym:r:${SLUG}#slugify`;
const VERSION = `sym:r:${SLUG}#SLUG_VERSION`;
const GONE = "sym:r:packages/utils/src/gone.ts#cacheSlug";
const WS = "ws:r:@acme/utils";

const detail = (): EstimateDetail => ({
  estimate: {
    plan_id: PLAN,
    state: "proposed",
    base_sha: "0123456789abcdef",
    area: [
      { id: SLUGIFY, confidence: 0.86 },
      { id: VERSION, confidence: 0.5 },
      { id: GONE, confidence: 0.3 },
    ],
  },
  radius: { direct: 3, potential: 8, reachable: 27 },
  missing: [GONE],
  nodes: [
    { id: SLUGIFY, name: "slugify", path: SLUG, ws: WS },
    { id: VERSION, name: "SLUG_VERSION", path: SLUG, ws: WS },
  ],
});

/** A server with one estimate (or none); a PUT answers with the body it was given. */
function server(opts: { none?: boolean; refuse?: boolean } = {}) {
  let current = detail();
  const summary = { plan_id: PLAN, state: "proposed", base_sha: current.estimate.base_sha, area_total: 3 };
  const inner = installMockFetch((url) => {
    if (url.pathname === "/api/estimates")
      return { status: 200, body: { estimates: opts.none ? [] : [summary] } };
    if (url.pathname.startsWith("/api/estimates/")) return { status: 200, body: current };
    return undefined;
  });
  const mock = globalThis.fetch;
  const puts: { url: string; body: { area: { id: string; confidence: number }[]; state: string } }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "PUT") return mock(input, init);
    const body = JSON.parse(String(init.body));
    puts.push({ url: String(input), body });
    if (opts.refuse) return Response.json({ error: "area_too_large" }, { status: 400 });
    current = {
      ...current,
      estimate: { ...current.estimate, ...body },
      nodes: current.nodes.filter((n) => body.area.some((a: { id: string }) => a.id === n.id)),
    };
    return Response.json(current);
  }) as typeof fetch;
  return { ...inner, puts };
}

function open(hash = "#/project-map") {
  window.location.hash = hash;
  estimateStore.setOn(true);
  return render(
    <StoreProvider>
      <PlanLayerToggle />
      <PlanPanel />
    </StoreProvider>,
  );
}

beforeEach(() => estimateStore.reset());
afterEach(() => estimateStore.reset());

describe("Plan panel", () => {
  it("chooses the only estimate and lists its area by file, with the missing ids apart", async () => {
    server();
    open();
    await screen.findByText("slugify");
    expect(window.location.hash).toContain(`plan=${encodeURIComponent(PLAN).replace(/%20/g, "+")}`);
    const area = screen.getByRole("region", { name: "Planned area" });
    expect(area.textContent).toContain(SLUG);
    expect(area.textContent).toContain("Area 2of 40");
    expect(area.textContent).toContain("0.86");
    expect(within(screen.getByTestId("plan-missing")).getByText("cacheSlug")).toBeDefined();
    expect(screen.getByTestId("plan-radius").textContent).toBe("3 direct, 8 potential, 27 reachable");
    expect(screen.getByTestId("plan-state").textContent).toBe("Proposed");
  });

  it("saves a removal as proposed, keeping the missing id", async () => {
    const { puts } = server();
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Remove slugify" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.url).toBe(`/api/estimates/${encodeURIComponent(PLAN)}`);
    expect(puts[0]?.body).toEqual({
      area: [
        { id: VERSION, confidence: 0.5 },
        { id: GONE, confidence: 0.3 },
      ],
      state: "proposed",
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove slugify" })).toBeNull());
  });

  it("adds the selected node with confidence 1", async () => {
    const { puts } = server();
    open(`#/project-map?sel=${encodeURIComponent(FILE)}`);
    await screen.findByText("slugify");
    fireEvent.click(screen.getByRole("button", { name: "Add selected node" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.body.area.at(-1)).toEqual({ id: FILE, confidence: 1 });
    expect(puts[0]?.body.state).toBe("proposed");
  });

  it("has nothing to add without a selection", async () => {
    server();
    open();
    await screen.findByText("slugify");
    const add = screen.getByRole("button", { name: "Add selected node" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
  });

  it("confirms the area and announces it", async () => {
    const { puts } = server();
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm area" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Area confirmed"));
    expect(puts[0]?.body).toEqual({ area: detail().estimate.area, state: "confirmed" });
    await screen.findByText("Confirmed");
  });

  it("shows the message when a 41st node is refused", async () => {
    server({ refuse: true });
    open(`#/project-map?sel=${encodeURIComponent(FILE)}`);
    await screen.findByText("slugify");
    fireEvent.click(screen.getByRole("button", { name: "Add selected node" }));
    expect((await screen.findByRole("alert")).textContent).toBe(TOO_MANY);
  });

  it("says how to make an estimate when there is none", async () => {
    server({ none: true });
    open();
    expect((await screen.findByTestId("plan-empty")).textContent).toBe(
      "No estimates yet.Run /codeplumb:plan with a description of the change.",
    );
  });

  it("is switched on by a link with a plan and off by the switch, which drops the plan", async () => {
    server();
    window.location.hash = `#/project-map?plan=${encodeURIComponent(PLAN)}`;
    render(
      <StoreProvider>
        <PlanLayerToggle />
      </StoreProvider>,
    );
    const toggle = await screen.findByTestId("plan-toggle");
    await waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await waitFor(() => expect(window.location.hash).toBe("#/project-map"));
  });
});

describe("plan model", () => {
  it("steps confidence under 0.4, 0.4 to 0.7 and above 0.7", () => {
    expect([0.39, 0.4, 0.7, 0.71].map(confidenceStep)).toEqual([1, 2, 2, 3]);
  });

  it("puts a function on its file, else its folder, else its workspace", () => {
    const tiles = (nodes: { id: string; kind: string; path?: string }[]) => {
      const map = { index: new Map(nodes.map((n, i) => [n.id, i])), nodes };
      return planTiles(map, detail().estimate.area, detail()).map((t) => [nodes[t.index]?.id, t.confidence]);
    };
    const ws = { id: WS, kind: "workspace", path: "packages/utils" };
    const dir = { id: "dir:packages/utils/src", kind: "dir", path: "packages/utils/src" };
    expect(tiles([ws, dir, { id: FILE, kind: "file", path: SLUG }])).toEqual([[FILE, 0.86]]);
    expect(tiles([ws, dir])).toEqual([[dir.id, 0.86]]);
    expect(tiles([ws])).toEqual([[WS, 0.86]]);
  });

  it("keeps the chosen plan out of the view's filters", () => {
    expect(viewFilters({ plan: PLAN, hideTests: "false" })).toEqual({ hideTests: "false" });
  });
});
