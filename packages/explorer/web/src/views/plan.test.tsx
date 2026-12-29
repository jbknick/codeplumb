// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AnimatePresence } from "motion/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EstimateDetail } from "../api.ts";
import { viewFromRoute } from "../curation.ts";
import { StoreProvider } from "../store.tsx";
import { installMockFetch } from "../testUtils.tsx";
import { CHANGED, estimateStore, NOT_INDEXED, usePlanLayer } from "./estimateStore.ts";
import { PlanLayerToggle } from "./PlanLayerToggle.tsx";
import { PlanPanel } from "./PlanPanel.tsx";
import { confidenceStep, planTiles, TOO_MANY, viewFilters } from "./planModel.ts";
import { teamStore } from "./teamStore.ts";

const PLAN = "plan:file:docs/cache.md";
const SLUG = "packages/utils/src/slug.ts";
const FILE = `file:r:${SLUG}`;
const SLUGIFY = `sym:r:${SLUG}#slugify`;
const VERSION = `sym:r:${SLUG}#SLUG_VERSION`;
const GONE = "sym:r:packages/utils/src/gone.ts#cacheSlug";
const WS = "ws:r:@acme/utils";

const detail = (): EstimateDetail => ({
  version: "v1",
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

/** A server with one estimate (or none); a PUT saves the body it was given under a new version. */
function server(
  opts: { none?: boolean; refuse?: string; full?: boolean; two?: boolean; slow?: boolean } = {},
) {
  let current = detail();
  if (opts.full) {
    const more = Array.from({ length: 37 }, (_, i) => ({ id: `sym:r:${SLUG}#n${i}`, confidence: 0.2 }));
    current.estimate.area.push(...more);
  }
  const summary = { plan_id: PLAN, state: "proposed", base_sha: current.estimate.base_sha, area_total: 3 };
  const second = { ...summary, plan_id: "plan:file:docs/other.md" };
  const list = opts.two ? [summary, second] : [summary];
  const inner = installMockFetch((url) => {
    if (url.pathname === "/api/estimates") return { status: 200, body: { estimates: opts.none ? [] : list } };
    if (url.pathname.startsWith("/api/estimates/")) return { status: 200, body: current };
    return undefined;
  });
  const mock = globalThis.fetch;
  type Sent = { area: { id: string; confidence: number }[]; state: string; version: string };
  const puts: { url: string; body: Sent }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "PUT") return mock(input, init);
    const body = JSON.parse(String(init.body));
    puts.push({ url: String(input), body });
    if (opts.slow) await new Promise((r) => setTimeout(r, 200));
    if (opts.refuse) return Response.json({ error: opts.refuse }, { status: 400 });
    if (body.version !== current.version)
      return Response.json({ error: "estimate_changed" }, { status: 409 });
    const { version: _sent, ...saved } = body;
    current = {
      ...current,
      version: `${current.version}+`,
      estimate: { ...current.estimate, ...saved },
      nodes: current.nodes.filter((n) => body.area.some((a: { id: string }) => a.id === n.id)),
    };
    return Response.json(current);
  }) as typeof fetch;
  /** Another process saves a new proposal for the same plan. */
  const propose = () => {
    current = {
      ...current,
      version: "v2",
      estimate: { ...current.estimate, base_sha: "f".repeat(16), area: [{ id: VERSION, confidence: 0.9 }] },
      missing: [],
      nodes: current.nodes.filter((n) => n.id === VERSION),
    };
  };
  const another = () => list.push(second);
  return { ...inner, puts, propose, another };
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
afterEach(() => {
  estimateStore.reset();
  teamStore.reset();
});

/** As on the map: the panel stays mounted while it animates out. */
function PanelLayer() {
  const { on } = usePlanLayer();
  return <AnimatePresence>{on && <PlanPanel key="plan-panel" />}</AnimatePresence>;
}

describe("Plan panel", () => {
  it("chooses the only estimate and lists its area by file, with the missing ids apart", async () => {
    server();
    open();
    await screen.findByText("slugify");
    expect(window.location.hash).toContain(`plan=${encodeURIComponent(PLAN).replace(/%20/g, "+")}`);
    const area = screen.getByRole("region", { name: "Planned area" });
    expect(area.textContent).toContain(SLUG);
    expect(area.textContent).toContain("Area 3of 40");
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
      version: "v1",
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove slugify" })).toBeNull());
  });

  it("removes an id that left the index", async () => {
    const { puts } = server();
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Remove cacheSlug" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.body.area.map((a) => a.id)).toEqual([SLUGIFY, VERSION]);
  });

  it("says why an id that left the index was not added", async () => {
    server({ refuse: "not_in_index" });
    open(`#/project-map?sel=${encodeURIComponent(FILE)}`);
    await screen.findByText("slugify");
    fireEvent.click(screen.getByRole("button", { name: "Add selected node" }));
    expect((await screen.findByRole("alert")).textContent).toBe(NOT_INDEXED);
  });

  it("keeps the header, the message and the buttons outside the part that scrolls", async () => {
    server({ refuse: "area_too_large" });
    open(`#/project-map?sel=${encodeURIComponent(FILE)}`);
    await screen.findByText("slugify");
    fireEvent.click(screen.getByRole("button", { name: "Add selected node" }));
    const scroll = screen.getByRole("region", { name: "Planned area" }).closest(".pl-scroll");
    expect(scroll).not.toBeNull();
    for (const el of [
      await screen.findByRole("alert"),
      screen.getByRole("button", { name: "Confirm area" }),
      screen.getByRole("button", { name: "Add selected node" }),
      screen.getByTestId("plan-state"),
    ])
      expect(scroll?.contains(el)).toBe(false);
  });

  it("starts the group of ids that left the index closed when the area is full", async () => {
    server({ full: true });
    open();
    const trigger = await screen.findByRole("button", { name: /No longer in the index/ });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("sends an edit queued before another estimate is picked, and holds the picker until then", async () => {
    const { puts } = server({ two: true, slow: true });
    open(`#/project-map?plan=${encodeURIComponent(PLAN)}`);
    fireEvent.click(await screen.findByRole("button", { name: "Remove slugify" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm area" }));
    const picker = screen.getByRole("combobox", { name: "Estimate" }) as HTMLSelectElement;
    await waitFor(() => expect(picker.disabled).toBe(true));
    await waitFor(() => expect(picker.disabled).toBe(false), { timeout: 3000 });
    expect(puts.map((p) => p.body.state)).toEqual(["proposed", "confirmed"]);
  });

  it("reads the list again when the tab gets focus, so a new plan can be picked", async () => {
    const { another } = server();
    open();
    await screen.findByText("slugify");
    expect(screen.queryByRole("combobox", { name: "Estimate" })).toBeNull();
    another();
    fireEvent.focus(window);
    await screen.findByRole("combobox", { name: "Estimate" });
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

  it("names the selected node beside the Add button", async () => {
    server();
    open(`#/project-map?sel=${encodeURIComponent(FILE)}`);
    const selected = await screen.findByTestId("plan-selected");
    expect(selected.textContent).toBe(`Selected: ${SLUG}`);
    expect(selected.nextElementSibling?.textContent).toContain("Add selected node");
  });

  it("has nothing to add without a selection", async () => {
    server();
    open();
    await screen.findByText("slugify");
    const add = screen.getByRole("button", { name: "Add selected node" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(screen.queryByTestId("plan-selected")).toBeNull();
  });

  it("confirms the area and announces it", async () => {
    const { puts } = server();
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm area" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Area confirmed"));
    expect(puts[0]?.body).toEqual({ area: detail().estimate.area, state: "confirmed", version: "v1" });
    await screen.findByText("Confirmed");
  });

  it("shows the message when a 41st node is refused", async () => {
    server({ refuse: "area_too_large" });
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

  it("reads the estimate again when the tab gets focus", async () => {
    const { propose } = server();
    open();
    await screen.findByText("slugify");
    propose();
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByText("slugify")).toBeNull());
    expect(screen.getByText("SLUG_VERSION")).toBeDefined();
  });

  it("does not send an edit made against what the focus then replaced", async () => {
    const { propose, puts } = server();
    open();
    const confirm = await screen.findByRole("button", { name: "Confirm area" });
    propose();
    // The click that brings the window back: focus first, then the button, before the read has answered.
    fireEvent.focus(window);
    fireEvent.click(confirm);
    expect((await screen.findByRole("alert")).textContent).toBe(CHANGED);
    expect(puts).toHaveLength(0);
    expect(screen.getByTestId("plan-state").textContent).toBe("Proposed");
  });

  it("shows the new area and says so when the server refuses a stale write", async () => {
    const { propose, puts } = server();
    open();
    const confirm = await screen.findByRole("button", { name: "Confirm area" });
    propose();
    fireEvent.click(confirm);
    expect((await screen.findByRole("alert")).textContent).toBe(CHANGED);
    expect(puts).toHaveLength(1);
    await waitFor(() => expect(screen.queryByText("slugify")).toBeNull());
    expect(screen.getByTestId("plan-state").textContent).toBe("Proposed");
  });

  it.each(["the close button", "the Plan switch", "turning Team on"])(
    "stays closed, with motion on and one estimate, after %s",
    async (way) => {
      server();
      window.location.hash = "#/project-map";
      estimateStore.setOn(true);
      render(
        <StoreProvider>
          <PlanLayerToggle />
          <PanelLayer />
        </StoreProvider>,
      );
      await screen.findByText("slugify");
      if (way === "turning Team on") act(() => teamStore.setOn(true));
      else if (way === "the Plan switch") fireEvent.click(screen.getByTestId("plan-toggle"));
      else fireEvent.click(screen.getByRole("button", { name: "Hide the Plan layer" }));
      await waitFor(() => expect(screen.queryByTestId("plan-panel")).toBeNull(), { timeout: 3000 });
      expect(estimateStore.get().on).toBe(false);
      expect(window.location.hash).toBe("#/project-map");
    },
  );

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

  it("never stores the chosen plan in a saved view", () => {
    const filters = { plan: PLAN, hideTests: "false" };
    const saved = viewFromRoute("mine", "Mine", { view: "project-map", level: null, focus: null, filters });
    expect(saved.spec.filters).toEqual({ hideTests: "false" });
  });

  it("keeps the chosen plan out of the view's filters", () => {
    expect(viewFilters({ plan: PLAN, hideTests: "false" })).toEqual({ hideTests: "false" });
  });
});
