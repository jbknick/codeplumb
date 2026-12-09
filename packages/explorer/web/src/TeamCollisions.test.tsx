// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import changeSets from "../../../../fixtures/team-changesets/change-sets.json";
import expectedCollisions from "../../../../fixtures/team-changesets/expected-collisions.json";
import { mockTeamLayer } from "../mock/team.ts";
import type { TeamChangeSet, TeamCollision, TeamLayerData } from "./api.ts";
import { StoreProvider } from "./store.tsx";
import { installMockFetch } from "./testUtils.tsx";
import { CollisionSection, RowBadges, TierBadge } from "./views/TeamCollisions.tsx";
import { TeamLayerPanel } from "./views/TeamLayerPanel.tsx";
import { badgeName, badgeText, collisionPins, collisionsOf, sharedText } from "./views/teamModel.ts";
import { teamStore } from "./views/teamStore.ts";

const REPO = "fixture/pnpm-turbo";
const fx = (path: string, name?: string) =>
  name === undefined ? `file:${REPO}:${path}` : `sym:${REPO}:${path}#${name}`;

/** The name the server gives a node: a symbol's name, a file's last path segment. */
const shortName = (id: string): string =>
  (id.includes("#") ? id.split("#").at(-1) : id.split("/").at(-1)) ?? id;

/** The fixture's four change sets as the explorer's server answers them (the map fields are not needed here). */
function fixtureData(): TeamLayerData {
  const sets: TeamChangeSet[] = changeSets.map((cs) => ({
    id: cs.id,
    source: cs.source as TeamChangeSet["source"],
    kind: cs.source as TeamChangeSet["kind"],
    updated_at: cs.updated_at,
    state: cs.state as TeamChangeSet["state"],
    owner: cs.owner,
    head_ref: cs.head_ref,
    title: cs.title,
    pr: cs.pr,
    nodes: cs.nodes,
    radius: cs.radius as TeamChangeSet["radius"],
    nodes_total: cs.nodes.length,
    radius_total: cs.radius.length,
    map_nodes: [],
    direct_uses: [],
  }));
  return {
    available: true,
    age_s: 720,
    generated_at: "2026-11-25T14:00:00Z",
    change_sets: sets,
    collisions: (expectedCollisions as Omit<TeamCollision, "names">[]).map((c) => ({
      ...c,
      names: c.nodes.map(shortName),
    })),
    people: ["ana", "lee", "sam"],
  };
}
const idOf = (data: TeamLayerData, ref: string): TeamChangeSet => {
  const cs = data.change_sets.find((c) => c.head_ref === ref);
  if (!cs) throw new Error(`no change set ${ref}`);
  return cs;
};
const withCollision = (data: TeamLayerData, patch: Partial<TeamCollision>, at = 0): TeamLayerData => ({
  ...data,
  collisions: data.collisions.map((c, i) => (i === at ? { ...c, ...patch } : c)),
});

beforeEach(() => teamStore.reset());
afterEach(() => teamStore.reset());

describe("collision model", () => {
  it("lists a change set's collisions with the other side, whichever of a and b it is", () => {
    const data = fixtureData();
    const queries = collisionsOf(data, idOf(data, "feat/queries").id);
    expect(queries.map((r) => [r.collision.tier, r.other.head_ref, r.other.owner])).toEqual([
      ["potential", "feat/slug-cache", "ana"],
      ["reachable", "feat/debounce-delay", "sam"],
    ]);
    const cache = collisionsOf(data, idOf(data, "feat/slug-cache").id);
    expect(cache.map((r) => [r.collision.tier, r.other.head_ref, r.collision.own])).toEqual([
      ["direct", "feat/slug-docs", true],
      ["direct", "feat/slug-rename", undefined],
      ["potential", "feat/queries", true],
    ]);
    expect(collisionsOf(data, idOf(data, "feat/date-utc").id)).toEqual([]);
    expect(collisionsOf(null, "x")).toEqual([]);
  });

  it("names the tier in the badge text and in the accessible name, with via hub when only a hub links the pair", () => {
    // The pair of slug-docs and slug-rename is two people's: no ownership in the name.
    const direct = fixtureData().collisions[1] as TeamCollision;
    expect(direct.own).toBeUndefined();
    expect(badgeText(direct)).toBe("direct");
    expect(badgeName(direct, "feat/slug-rename")).toBe("direct collision with feat/slug-rename");
    const hub: TeamCollision = { ...direct, tier: "reachable", via_hub: true };
    expect(badgeText(hub)).toBe("reachable via hub");
    expect(badgeName(hub, "feat/x")).toBe("reachable collision with feat/x, only through a hub");
  });

  it("ends the name of a collision between two of one person's change sets with `, both changes are yours`", () => {
    const own = fixtureData().collisions[0] as TeamCollision;
    expect(own.own).toBe(true);
    expect(badgeName(own, "feat/slug-docs")).toBe(
      "direct collision with feat/slug-docs, both changes are yours",
    );
    expect(badgeName({ ...own, via_hub: true }, "feat/x")).toBe(
      "direct collision with feat/x, only through a hub, both changes are yours",
    );
    expect(badgeName({ ...own, own: undefined }, "feat/x")).toBe("direct collision with feat/x");
  });

  it("shows up to 3 shared names, then the rest as a count", () => {
    const nodes = ["a", "b", "c", "d", "e"].map((n) => fx(`src/${n}.ts`, n));
    const names = nodes.map(shortName);
    expect(sharedText({ a: "x", b: "y", tier: "direct", nodes, names, nodes_total: 5 })).toEqual({
      names: ["a", "b", "c"],
      more: 2,
    });
    expect(
      sharedText({
        a: "x",
        b: "y",
        tier: "direct",
        nodes: nodes.slice(0, 2),
        names: names.slice(0, 2),
        nodes_total: 9,
      }).more,
    ).toBe(7);
    expect(
      sharedText({
        a: "x",
        b: "y",
        tier: "direct",
        nodes: nodes.slice(0, 2),
        names: names.slice(0, 2),
        nodes_total: 2,
      }).more,
    ).toBe(0);
  });

  it("puts a pin on the first changed tile of each side: slug.ts 4, queries.ts 2 and useDebounce.ts 1 for the fixture", () => {
    const data = fixtureData();
    const all = new Set(data.change_sets.map((c) => c.id));
    const known = (id: string) => id.startsWith("file:");
    const pins = collisionPins(data, all, known);
    expect(pins.map((p) => [p.id.split("/").at(-1), p.count, p.tier])).toEqual([
      ["useDebounce.ts", 1, "reachable"],
      ["queries.ts", 2, "potential"],
      ["slug.ts", 4, "direct"],
    ]);
    // Picking a change set takes no pin away: the pins say which change sets they stand for, and the picked one's own
    // pins are the ones that pulse. feat/queries is on all three pins; feat/date-utc is on none.
    const ofSet = (ref: string) =>
      pins.filter((p) => p.sets.includes(idOf(data, ref).id)).map((p) => p.count);
    expect(ofSet("feat/queries")).toEqual([1, 2, 4]);
    expect(ofSet("feat/date-utc")).toEqual([]);
    // Nobody ticked is shown: with only lee visible, no collision involves a visible side.
    expect(collisionPins(data, new Set([idOf(data, "feat/date-utc").id]), known)).toEqual([]);
    // A map with no tile for a file falls back to the file's tile for a symbol, and no pin without any tile.
    expect(collisionPins(data, all, () => false)).toEqual([]);
    const symbolsOnly = collisionPins(data, all, (id) => id === fx("packages/utils/src/slug.ts"));
    expect(symbolsOnly.map((p) => [p.id.split("/").at(-1), p.count])).toEqual([["slug.ts", 4]]);
  });
});

describe("TierBadge", () => {
  it("is the tier as text, with an accessible name that says what it is about", () => {
    const data = fixtureData();
    render(<RowBadges data={data} set={idOf(data, "feat/slug-cache")} />);
    const direct = screen.getByRole("img", { name: "direct collision with feat/slug-rename" });
    expect(direct.textContent).toBe("direct");
    expect(direct.getAttribute("data-tier")).toBe("direct");
    // A different owner's change: no icon, no ownership, and nothing to focus.
    expect(direct.querySelector("svg")).toBeNull();
    expect(direct.hasAttribute("tabindex")).toBe(false);
    expect(direct.getAttribute("data-own")).toBeNull();
    const potential = screen.getByRole("button", {
      name: "potential collision with feat/queries, both changes are yours",
    });
    expect(potential.textContent).toBe("potential");
    // The other change's ref sits beside each badge, as text.
    expect(screen.getByText("feat/slug-rename").tagName).toBe("CODE");
    expect(screen.getByText("feat/queries").tagName).toBe("CODE");
  });

  it("says via hub after the tier for a collision that exists only through a collapsed hub", () => {
    const data = withCollision(fixtureData(), { tier: "reachable", via_hub: true }, 1);
    render(<RowBadges data={data} set={idOf(data, "feat/slug-rename")} />);
    const badge = screen.getByRole("img", {
      name: "reachable collision with feat/slug-docs, only through a hub",
    });
    expect(badge.textContent).toBe("reachable via hub");
    expect(badge.getAttribute("data-tier")).toBe("reachable");
  });

  describe("a collision between two change sets of one owner", () => {
    const own = () => {
      const data = fixtureData();
      render(<RowBadges data={data} set={idOf(data, "feat/slug-cache")} />);
      return screen.getByRole("button", {
        name: "direct collision with feat/slug-docs, both changes are yours",
      });
    };

    it("is a native button (never inside another), with a decorative user icon before the tier", () => {
      const badge = own();
      expect(badge.textContent).toBe("direct");
      expect(badge.getAttribute("data-own")).toBe("true");
      const icon = badge.querySelector("svg");
      expect(icon?.getAttribute("aria-hidden")).toBe("true");
      expect(icon === badge.firstElementChild).toBe(true);
      expect(badge.tagName).toBe("BUTTON");
      expect(badge.getAttribute("type")).toBe("button");
      expect(badge.closest("button:not([data-testid=collision-badge])")).toBeNull();
      // The ownership is in the name as well as the icon, and no other badge of the row has an icon or a tab stop.
      for (const other of screen.getAllByRole("img")) {
        if (other.getAttribute("data-own") === "true") continue;
        expect(other.querySelector("svg")).toBeNull();
        expect(other.hasAttribute("tabindex")).toBe(false);
      }
    });

    it("opens the tooltip `Both changes are yours` on keyboard focus at once, and Escape closes it", async () => {
      const badge = own();
      expect(screen.queryByText("Both changes are yours")).toBeNull();
      act(() => badge.focus());
      const tip = await screen.findByText("Both changes are yours");
      expect(tip.closest("[data-slot=tooltip-content]")).not.toBeNull();
      fireEvent.keyDown(badge, { key: "Escape" });
      await waitFor(() => expect(screen.queryByText("Both changes are yours")).toBeNull());
    });

    it("opens the tooltip after a pause of the pointer, not at once", async () => {
      // Only the fake clock moves, so a loaded machine cannot run past the pause.
      vi.useFakeTimers({ shouldAdvanceTime: false });
      try {
        const badge = own();
        fireEvent.mouseEnter(badge);
        fireEvent.mouseMove(badge);
        expect(screen.queryByText("Both changes are yours")).toBeNull();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(299);
        });
        expect(screen.queryByText("Both changes are yours")).toBeNull();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(400);
        });
        expect(screen.getByText("Both changes are yours")).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("has no tooltip text in the name of the badge of another owner's change", () => {
      const data = fixtureData();
      render(<RowBadges data={data} set={idOf(data, "feat/slug-rename")} />);
      expect(screen.queryByText("Both changes are yours")).toBeNull();
      for (const badge of screen.getAllByTestId("collision-badge"))
        expect(badge.getAttribute("aria-label")).not.toMatch(/yours/);
    });
  });

  it("renders nothing for a change set with no collision", () => {
    const data = fixtureData();
    const { container } = render(<RowBadges data={data} set={idOf(data, "feat/date-utc")} />);
    expect(container.textContent).toBe("");
  });

  it("renders its text with no name of its own when it sits in a row of text", () => {
    render(<TierBadge collision={expectedCollisions[1] as TeamCollision} />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByText("direct")).toBeTruthy();
  });
});

describe("CollisionSection", () => {
  it("lists each collision as one button: tier, the other change's ref and owner, the shared names", () => {
    const data = fixtureData();
    const onPick = vi.fn();
    render(<CollisionSection data={data} set={idOf(data, "feat/queries")} onPick={onPick} />);
    expect(screen.getByRole("heading", { name: /Collisions/ })).toBeTruthy();
    const row = screen.getByRole("button", { name: /potential with feat\/slug-cache by ana/ });
    expect(row.textContent).toBe(
      "potential with feat/slug-cache by anaShared: listPostsLand first: ana's feat/slug-cache, it is upstreamit is upstream",
    );
    fireEvent.click(row);
    expect(onPick).toHaveBeenCalledWith(idOf(data, "feat/slug-cache").id);
  });

  it("marks an own collision's row: the icon on the badge, the words in the name of the row", () => {
    const data = fixtureData();
    render(<CollisionSection data={data} set={idOf(data, "feat/queries")} onPick={() => {}} />);
    const row = screen.getByRole("button", { name: /potential with feat\/slug-cache by ana/ });
    expect(row.getAttribute("aria-label")).toBe(
      "potential with feat/slug-cache by ana. Shared: listPosts, both changes are yours. Land first: ana's feat/slug-cache, it is upstream",
    );
    expect(row.querySelector("[data-testid=collision-badge] svg")?.getAttribute("aria-hidden")).toBe("true");
    // The words of ownership are the tooltip's and the name's, never the row's text.
    expect(row.textContent).not.toContain("yours");
  });

  it("leaves a row of two owners as it was, with no icon and no tooltip", () => {
    const data = fixtureData();
    render(<CollisionSection data={data} set={idOf(data, "feat/slug-rename")} onPick={() => {}} />);
    const row = screen.getByRole("button", { name: /direct with feat\/slug-cache by ana/ });
    expect(row.getAttribute("aria-label")).toBe(
      "direct with feat/slug-cache by ana. Shared: slug.ts, slugify. Land first: sam's feat/slug-rename, smaller blast radius",
    );
    // The only icon is the land-first arrow: no badge icon, no own mark.
    expect(row.querySelectorAll("svg")).toHaveLength(1);
    expect(row.querySelector("[data-testid=collision-badge] svg")).toBeNull();
  });

  it("shows the shared nodes of a collision on either side of it, and and <n> more past 3", () => {
    const data = fixtureData();
    const nodes = ["a", "b", "c", "d", "e"].map((n) => fx(`packages/utils/src/${n}.ts`, n));
    const cut = withCollision(data, { nodes, names: nodes.map(shortName), nodes_total: 8 }, 2);
    render(<CollisionSection data={cut} set={idOf(cut, "feat/slug-rename")} onPick={() => {}} />);
    const row = screen.getByRole("button", { name: /direct with feat\/slug-cache by ana/ });
    expect(row.textContent).toContain("direct with feat/slug-cache by anaShared: a, b, c and 5 more");
  });

  it("says which change should land first, under the row, with the reason as text and as the line's title", () => {
    const data = fixtureData();
    render(<CollisionSection data={data} set={idOf(data, "feat/queries")} onPick={() => {}} />);
    const line = screen.getByTestId("land-first");
    expect(line.textContent).toBe("Land first: ana's feat/slug-cache, it is upstream");
    expect(line.closest("[title]")?.getAttribute("title")).toBe("it is upstream");
    expect(line.querySelector("code")?.textContent).toBe("feat/slug-cache");
    // The reason is text, not only a tooltip: a visually hidden suffix, and a muted line a sighted reader sees.
    expect(line.querySelector(".sr-only")?.textContent).toBe(", it is upstream");
    expect(screen.getByTestId("land-first-reason").textContent).toBe("it is upstream");
    // The arrow is decoration: the words carry the advice.
    expect(line.parentElement?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    // It sits inside the collision's own button, so it is read with the collision.
    expect(line.closest("button")?.getAttribute("aria-label")).toContain("Land first: ana's feat/slug-cache");
  });

  it("shows no land-first line under a reachable collision", () => {
    const data = fixtureData();
    render(<CollisionSection data={data} set={idOf(data, "feat/queries")} onPick={() => {}} />);
    const reachable = screen.getByRole("button", { name: /reachable with feat\/debounce-delay by sam/ });
    expect(reachable.textContent).toBe("reachable with feat/debounce-delay by samShared: useDebounce");
    expect(reachable.querySelector("[data-testid=land-first]")).toBeNull();
    expect(screen.getAllByTestId("land-first")).toHaveLength(1);
    // Even advice that reached the client on a reachable collision is not shown.
    const forced = withCollision(
      data,
      { land_first: idOf(data, "feat/queries").id, land_first_reason: "older" },
      4,
    );
    const { container } = render(
      <CollisionSection data={forced} set={idOf(forced, "feat/debounce-delay")} onPick={() => {}} />,
    );
    expect(container.querySelector("[data-testid=land-first]")).toBeNull();
  });

  it("names each reason in its words and the change that lands first, whichever side the picked change is", () => {
    const data = fixtureData();
    const slugRename = idOf(data, "feat/slug-rename");
    render(<CollisionSection data={data} set={slugRename} onPick={() => {}} />);
    const lines = screen.getAllByTestId("land-first").map((el) => el.textContent);
    // slug-docs and slug-rename (same age order), slug-cache and slug-rename: rename lands first, by size and by age.
    expect(lines).toEqual([
      "Land first: sam's feat/slug-rename, opened first",
      "Land first: sam's feat/slug-rename, smaller blast radius",
    ]);
    expect(screen.getAllByTestId("land-first-reason").map((el) => el.textContent)).toEqual([
      "opened first",
      "smaller blast radius",
    ]);
  });

  it("has no land-first line when the advice names a change outside the pair or has no reason", () => {
    const data = fixtureData();
    const queries = idOf(data, "feat/queries");
    const strange = withCollision(data, { land_first: "cs:pr:fixture/pnpm-turbo#999" }, 3);
    const { container, unmount } = render(
      <CollisionSection data={strange} set={queries} onPick={() => {}} />,
    );
    expect(container.querySelector("[data-testid=land-first]")).toBeNull();
    unmount();
    const bare = withCollision(data, { land_first_reason: undefined }, 3);
    const again = render(<CollisionSection data={bare} set={queries} onPick={() => {}} />);
    expect(again.container.querySelector("[data-testid=land-first]")).toBeNull();
  });

  it("says there are none, in one quiet line, for a change set with no collision", () => {
    const data = fixtureData();
    render(<CollisionSection data={data} set={idOf(data, "feat/date-utc")} onPick={() => {}} />);
    expect(screen.getByText("No collisions with other open changes")).toBeTruthy();
    expect(screen.queryAllByRole("button", { name: /with/ })).toHaveLength(0);
  });

  it("is a collapsible: the trigger folds the list away and back", async () => {
    const data = fixtureData();
    render(<CollisionSection data={data} set={idOf(data, "feat/queries")} onPick={() => {}} />);
    const trigger = screen.getByRole("button", { name: /Collisions/ });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(trigger);
    await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
    fireEvent.click(trigger);
    await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  });

  it("renders a teammate's text as text, never as markup", () => {
    const data = fixtureData();
    const evil = "<img src=x onerror=alert(1)>";
    const set = idOf(data, "feat/slug-rename");
    const next: TeamLayerData = {
      ...data,
      change_sets: data.change_sets.map((c) =>
        c.id === set.id ? { ...c, head_ref: evil, owner: "<b>sam</b>" } : c,
      ),
    };
    const { container } = render(
      <CollisionSection data={next} set={idOf(next, "feat/slug-cache")} onPick={() => {}} />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain(evil);
    expect(container.textContent).toContain("<b>sam</b>");
  });

  it("renders the owner and the ref of the change that lands first as text, never as markup", () => {
    const data = fixtureData();
    const evil = "<img src=x onerror=alert(1)>";
    const set = idOf(data, "feat/slug-cache");
    const next: TeamLayerData = {
      ...data,
      change_sets: data.change_sets.map((c) =>
        c.id === set.id ? { ...c, head_ref: evil, owner: "<b>ana</b>" } : c,
      ),
    };
    const { container } = render(
      <CollisionSection data={next} set={idOf(next, "feat/queries")} onPick={() => {}} />,
    );
    const line = container.querySelector("[data-testid=land-first]");
    expect(line?.querySelector("img")).toBeNull();
    expect(line?.querySelector("b")).toBeNull();
    expect(line?.textContent).toContain(`Land first: <b>ana</b>'s ${evil}`);
  });
});

describe("Team panel with collisions", () => {
  async function open(data: TeamLayerData = fixtureData()) {
    window.location.hash = "#/project-map?scenario=team";
    installMockFetch((url) => (url.pathname === "/api/team/layer" ? { status: 200, body: data } : undefined));
    await teamStore.load("team");
    act(() => teamStore.setOn(true));
    return render(
      <StoreProvider>
        <TeamLayerPanel />
      </StoreProvider>,
    );
  }
  const row = (ref: string): HTMLElement => {
    const el = screen
      .getAllByTestId("team-entry")
      .find((e) => within(e).queryByTestId("team-entry-ref")?.textContent === ref);
    if (!el) throw new Error(`no row ${ref}`);
    return el;
  };

  it("puts the tier badges on the colliding rows and none on the others", async () => {
    await open();
    await screen.findAllByTestId("team-entry");
    const names = (ref: string) =>
      within(row(ref))
        .queryAllByTestId("collision-badge")
        .map((b) => b.getAttribute("aria-label"));
    expect(names("feat/slug-cache")).toEqual([
      "direct collision with feat/slug-docs, both changes are yours",
      "direct collision with feat/slug-rename",
      "potential collision with feat/queries, both changes are yours",
    ]);
    expect(names("feat/slug-rename")).toEqual([
      "direct collision with feat/slug-docs",
      "direct collision with feat/slug-cache",
    ]);
    expect(names("feat/queries")).toEqual([
      "potential collision with feat/slug-cache, both changes are yours",
      "reachable collision with feat/debounce-delay",
    ]);
    expect(names("feat/debounce-delay")).toEqual(["reachable collision with feat/queries"]);
    expect(names("feat/slug-docs")).toEqual([
      "direct collision with feat/slug-cache, both changes are yours",
      "direct collision with feat/slug-rename",
    ]);
    expect(names("feat/date-utc")).toEqual([]);
  });

  it("never nests a badge in a button: an own badge is a button, and the row's button holds none", async () => {
    await open();
    await screen.findAllByTestId("team-entry");
    for (const badge of screen.getAllByTestId("collision-badge")) {
      expect(badge.closest("button:not([data-testid=collision-badge])")).toBeNull();
      expect(badge.tagName === "BUTTON").toBe(badge.getAttribute("data-own") === "true");
    }
    for (const btn of document.querySelectorAll(".team-entry-btn"))
      expect(btn.querySelector("[data-testid=collision-badge]")).toBeNull();
  });

  it("opens Collisions first under the picked row, above the rings; a row picks the other change set", async () => {
    await open();
    await screen.findAllByTestId("team-entry");
    fireEvent.click(within(row("feat/queries")).getAllByRole("button", { pressed: false })[0] as HTMLElement);
    const section = await screen.findByTestId("team-collisions");
    const detail = section.parentElement as HTMLElement;
    expect(detail.firstElementChild).toBe(section);
    expect(
      within(section).getByRole("button", { name: /potential with feat\/slug-cache by ana/ }),
    ).toBeTruthy();
    expect(within(detail).getByTestId("team-rings")).toBeTruthy();
    fireEvent.click(within(section).getByRole("button", { name: /potential with feat\/slug-cache by ana/ }));
    await waitFor(() => expect(teamStore.get().pickedId).toBe(idOf(fixtureData(), "feat/slug-cache").id));
    const next = await screen.findByTestId("team-collisions");
    expect(within(next).getAllByRole("button", { name: / with / })).toHaveLength(3);
  });

  it("says there are no collisions for a change set that has none", async () => {
    await open();
    await screen.findAllByTestId("team-entry");
    fireEvent.click(
      within(row("feat/date-utc")).getAllByRole("button", { pressed: false })[0] as HTMLElement,
    );
    const section = await screen.findByTestId("team-collisions");
    expect(section.textContent).toContain("No collisions with other open changes");
  });

  it("adds the owner of the other side to the person filter when the filter had hidden it", async () => {
    await open();
    await screen.findAllByTestId("team-entry");
    fireEvent.click(screen.getByRole("checkbox", { name: "sam" }));
    await waitFor(() => expect(screen.getAllByTestId("team-entry")).toHaveLength(2));
    fireEvent.click(
      within(row("feat/slug-rename")).getAllByRole("button", { pressed: false })[0] as HTMLElement,
    );
    const section = await screen.findByTestId("team-collisions");
    fireEvent.click(within(section).getByRole("button", { name: /direct with feat\/slug-cache by ana/ }));
    await waitFor(() => expect(teamStore.get().pickedId).toBe(idOf(fixtureData(), "feat/slug-cache").id));
    // The hidden owner is added to the filter, so the other change set's row is there.
    expect(teamStore.get().people).toEqual(["sam", "ana"]);
  });

  it("mock scenario: carries head_ref and collisions", () => {
    const mock = mockTeamLayer("team");
    expect(mock.collisions.length).toBeGreaterThan(0);
    for (const c of mock.collisions) {
      expect(mock.change_sets.some((s) => s.id === c.a)).toBe(true);
      expect(mock.change_sets.some((s) => s.id === c.b)).toBe(true);
    }
    expect(mock.change_sets.every((s) => s.head_ref.length > 0)).toBe(true);
  });
});
