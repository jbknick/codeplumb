// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import changeSets from "../../../../fixtures/team-changesets/change-sets.json";
import type { TeamChangeSet, TeamLayerData } from "./api.ts";
import { StoreProvider } from "./store.tsx";
import { installMockFetch } from "./testUtils.tsx";
import { TeamLayerPanel } from "./views/TeamLayerPanel.tsx";
import { visibleSets } from "./views/teamModel.ts";
import { teamStore } from "./views/teamStore.ts";

const EMPTY_TEXT = "No active sessions. A developer turns them on with team.upload.working on their machine.";

/** The fixture's change sets as the explorer's server answers them (the map fields are not needed here). */
function fixtureData(withSessions = true): TeamLayerData {
  const sets: TeamChangeSet[] = changeSets
    .filter((cs) => withSessions || cs.source !== "session")
    .map((cs) => ({
      id: cs.id,
      source: cs.source as TeamChangeSet["source"],
      kind: cs.source as TeamChangeSet["kind"],
      updated_at: cs.updated_at,
      state: cs.state as TeamChangeSet["state"],
      owner: cs.owner,
      head_ref: cs.head_ref,
      title: (cs as { title?: string }).title,
      pr: (cs as { pr?: number }).pr,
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
    collisions: [],
    people: [...new Set(sets.map((c) => c.owner))].sort(),
  };
}

async function open(data: TeamLayerData = fixtureData()) {
  window.location.hash = "#/project-map?scenario=team";
  installMockFetch((url) => (url.pathname === "/api/team/layer" ? { status: 200, body: data } : undefined));
  await teamStore.load("team");
  act(() => teamStore.setOn(true));
  render(
    <StoreProvider>
      <TeamLayerPanel />
    </StoreProvider>,
  );
  await screen.findAllByTestId("team-entry");
}

const tab = (name: string) => screen.getByRole("tab", { name });
const choose = (name: string) => fireEvent.click(tab(name));
const rows = () => screen.queryAllByTestId("team-entry");
const kinds = () => rows().map((r) => r.getAttribute("data-kind"));
const person = (name: string) => screen.getByRole("checkbox", { name });

beforeEach(() => teamStore.reset());
afterEach(() => {
  teamStore.reset();
  vi.useRealTimers();
});

describe("the Show filter", () => {
  it("is a tablist named Show with All, Pull requests, Branches and Sessions, on All at first", async () => {
    await open();
    const list = screen.getByRole("tablist", { name: "Show" });
    expect(
      within(list)
        .getAllByRole("tab")
        .map((t) => t.textContent),
    ).toEqual(["All", "Pull requests", "Branches", "Sessions"]);
    expect(tab("All").getAttribute("aria-selected")).toBe("true");
    expect(rows()).toHaveLength(8);
  });

  it("shows the two fixture sessions under Sessions and none of them under Pull requests", async () => {
    await open();
    choose("Sessions");
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(kinds()).toEqual(["session", "session"]);
    expect(rows().map((r) => r.getAttribute("data-entry-id"))).toEqual([
      "cs:session:fixture/pnpm-turbo:0123456789ab",
      "cs:session:fixture/pnpm-turbo:ba9876543210",
    ]);
    choose("Pull requests");
    await waitFor(() => expect(kinds()).toEqual(["pr", "pr", "pr", "pr"]));
    choose("Branches");
    await waitFor(() => expect(kinds()).toEqual(["branch", "branch"]));
    choose("All");
    await waitFor(() => expect(rows()).toHaveLength(8));
    expect(kinds().filter((k) => k === "session")).toHaveLength(2);
  });

  it("combines with the person filter: Sessions with a person shows only that person's sessions", async () => {
    await open();
    choose("Sessions");
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(person("ana"));
    await waitFor(() => expect(rows().map((r) => r.getAttribute("data-owner"))).toEqual(["ana", "ana"]));
    expect(kinds()).toEqual(["session", "session"]);
    // Pull requests with the same person: only ana's two pull requests.
    choose("Pull requests");
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(kinds()).toEqual(["pr", "pr"]);
    expect(rows().every((r) => r.getAttribute("data-owner") === "ana")).toBe(true);
    // A person with no session: none of the rows, and the list says nothing matches (sessions do exist).
    choose("Sessions");
    fireEvent.click(person("ana"));
    fireEvent.click(person("sam"));
    await waitFor(() => expect(rows()).toHaveLength(0));
    expect(screen.getByText("No open changes match the filters")).toBeTruthy();
    expect(screen.queryByText(EMPTY_TEXT)).toBeNull();
  });

  it("counts the filtered rows in the header and the list", async () => {
    await open();
    choose("Sessions");
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(screen.getByText("2 open")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Open changes" })).getByText("2")).toBeTruthy();
  });

  it("answers the pure filter the same way", () => {
    const data = fixtureData();
    expect(visibleSets(data, [], "session")).toHaveLength(2);
    expect(visibleSets(data, [], "pr").some((c) => c.kind === "session")).toBe(false);
    expect(visibleSets(data, ["ana"], "session")).toHaveLength(2);
    expect(visibleSets(data, ["sam"], "session")).toHaveLength(0);
    expect(visibleSets(data, [])).toHaveLength(8);
  });

  it("moves between the options with the arrow keys and picks the one it lands on", async () => {
    await open();
    const all = tab("All");
    all.focus();
    fireEvent.keyDown(all, { key: "ArrowRight" });
    await waitFor(() => expect(tab("Pull requests").getAttribute("aria-selected")).toBe("true"));
    fireEvent.keyDown(tab("Pull requests"), { key: "ArrowRight" });
    fireEvent.keyDown(tab("Branches"), { key: "ArrowRight" });
    await waitFor(() => expect(tab("Sessions").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(rows()).toHaveLength(2));
  });

  it("describes both filters for a screen reader, on the list", async () => {
    await open();
    const list = screen.getByRole("region", { name: "Open changes" });
    const words = () => document.getElementById(list.getAttribute("aria-describedby") ?? "")?.textContent;
    expect(words()).toBe("Filters: show All; people everyone.");
    choose("Sessions");
    fireEvent.click(person("ana"));
    await waitFor(() => expect(words()).toBe("Filters: show Sessions; people ana."));
    expect(screen.getByRole("group", { name: "Filters" })).toBeTruthy();
  });
});

describe("a session row", () => {
  it("says the owner, the branch, the number of changed nodes and how long ago it was updated", async () => {
    await open();
    choose("Sessions");
    await waitFor(() => expect(rows()).toHaveLength(2));
    const [live, quiet] = rows() as [HTMLElement, HTMLElement];
    expect(within(live).getByTestId("team-entry-ref").textContent).toBe("feat/slug-cache");
    expect(within(live).getByTestId("team-kind").textContent).toBe("session");
    expect(live.textContent).toContain("ana · 3 nodes · 5 min ago");
    expect(live.textContent).not.toContain("idle");
    expect(quiet.textContent).toContain("ana · 2 nodes · 45 min ago · idle");
  });

  it("is named with its kind, owner, branch, age and idle, so idle is never only the muted style", async () => {
    await open();
    choose("Sessions");
    await waitFor(() => expect(rows()).toHaveLength(2));
    const name = (row: HTMLElement) => within(row).getByRole("button", { pressed: false }).textContent ?? "";
    const [live, quiet] = rows() as [HTMLElement, HTMLElement];
    for (const part of ["session", "ana", "feat/slug-cache", "5 min ago"]) expect(name(live)).toContain(part);
    for (const part of ["session", "ana", "feat/slug-cache", "45 min ago · idle"])
      expect(name(quiet)).toContain(part);
  });

  it("mutes only the idle row", async () => {
    await open();
    choose("Sessions");
    await waitFor(() => expect(rows()).toHaveLength(2));
    const head = (row: HTMLElement) => row.querySelector(".team-entry-head") as HTMLElement;
    const [live, quiet] = rows() as [HTMLElement, HTMLElement];
    expect(head(live).classList.contains("is-idle")).toBe(false);
    expect(head(quiet).classList.contains("is-idle")).toBe(true);
    expect(head(quiet).getAttribute("data-idle")).toBe("true");
  });

  it("works its age out against the pull time, never the browser's clock", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2031-01-01T00:00:00Z"));
    await open();
    choose("Sessions");
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(screen.getAllByTestId("team-entry-age").map((e) => e.textContent)).toEqual([
      "5 min ago",
      "45 min ago · idle",
    ]);
  });

  it("shows the kind tag and the age only for what has them: a pull request has no age", async () => {
    await open();
    choose("Pull requests");
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(screen.queryAllByTestId("team-entry-age")).toHaveLength(0);
    expect(screen.getAllByTestId("team-kind").map((e) => e.textContent)).toEqual([
      "pull request",
      "pull request",
      "pull request",
      "pull request",
    ]);
  });

  it("shows no age before the first pull, but still the nodes", async () => {
    const data = { ...fixtureData(), generated_at: null };
    await open(data);
    choose("Sessions");
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(screen.queryAllByTestId("team-entry-age")).toHaveLength(0);
    expect(rows()[0]?.textContent).toContain("ana · 3 nodes");
  });

  it("puts the dashed key in the legend of a picked session, and not of a pull request", async () => {
    await open();
    choose("Sessions");
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(within(rows()[0] as HTMLElement).getAllByRole("button")[0] as HTMLElement);
    const legend = await screen.findByTestId("review-legend");
    expect(legend.textContent).toContain("Dashed: a session, not pushed");
    expect(screen.getByTestId("team-rings")).toBeTruthy();
    expect(screen.getAllByTestId("team-nodes")[0]?.textContent).toContain("parseTimestamp");
    expect(screen.getAllByTestId("team-nodes")[0]?.textContent).toContain("getPost");
    expect(screen.getAllByTestId("team-nodes")[0]?.textContent).toContain("createPost");
    choose("Pull requests");
    await waitFor(() => expect(screen.queryByTestId("review-legend")).toBeNull());
    fireEvent.click(within(rows()[0] as HTMLElement).getAllByRole("button")[0] as HTMLElement);
    expect((await screen.findByTestId("review-legend")).textContent).not.toContain("Dashed");
  });

  it("drops the picked change set when the filter hides it", async () => {
    await open();
    choose("Sessions");
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(within(rows()[0] as HTMLElement).getAllByRole("button")[0] as HTMLElement);
    await waitFor(() => expect(teamStore.get().pickedId).toBe("cs:session:fixture/pnpm-turbo:0123456789ab"));
    choose("Pull requests");
    await waitFor(() => expect(teamStore.get().pickedId).toBeNull());
  });
});

describe("the empty state", () => {
  it("says no sessions are active, and how a developer turns them on, when the cache has none", async () => {
    await open(fixtureData(false));
    expect(rows()).toHaveLength(6);
    choose("Sessions");
    await waitFor(() => expect(rows()).toHaveLength(0));
    const empty = screen.getByTestId("team-empty-sessions");
    expect(empty.textContent).toBe(EMPTY_TEXT);
    expect(within(empty).getByText("team.upload.working").tagName).toBe("CODE");
    // The other filters are not the empty state of sessions.
    choose("Pull requests");
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(screen.queryByTestId("team-empty-sessions")).toBeNull();
  });
});
