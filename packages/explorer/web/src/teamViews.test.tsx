// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { handleMockOverlayWrite } from "../mock/overlay.ts";
import { mockTeamViews } from "../mock/teamViews.ts";
import type { TeamViewsData } from "./api.ts";
import "./canvases.ts";
import { installMockFetch, renderApp } from "./testUtils.tsx";

const TEAM = "#/project-map?scenario=team";
const SPEC = { view: "project-map", level: "files", hidden: [], groups: [], filters: {} };

/** A saved view of the person's own, in the mock overlay. */
function ownView(id: string, name: string) {
  handleMockOverlayWrite("PUT", `/api/overlay/views/${id}`, { name, spec: SPEC });
}

const savedSection = () => screen.findByTestId("saved-views");
const teamList = () => screen.findByTestId("team-views-list");
const mineOf = (root: HTMLElement) => within(root).getByRole("group", { name: "Your views" });
const teamGroup = (root: HTMLElement) => within(root).getByTestId("team-group");

async function openCuration() {
  if (!screen.queryByRole("complementary", { name: "Filters" })) {
    fireEvent.click(await screen.findByTestId("filters-toggle"));
  }
  return screen.findByRole("region", { name: "Curation" });
}

describe("inline saved views in SideNav with a team cache", () => {
  it("lists your views, then a Team heading with the team's views, the default marked", async () => {
    ownView("api-trace", "Api trace");
    installMockFetch();
    renderApp(TEAM);
    const saved = await savedSection();
    const list = await teamList();
    const mine = mineOf(list);
    expect(within(mine).getByText("Api trace")).toBeTruthy();
    const team = teamGroup(list);
    expect(within(list).getByRole("group", { name: /^Team/ })).toBe(team);
    expect(within(team).getByTestId("views-pulled").textContent).toBe("pulled 12 min ago");
    const names = within(team)
      .getAllByTestId("team-view-item")
      .map((b) => b.textContent);
    expect(names).toHaveLength(3);
    expect(names.join("|")).toContain("Ownership map");
    // Your views come before the Team heading.
    expect(mine.compareDocumentPosition(team) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The default carries the badge and is announced as the team default; the others do not.
    const badges = within(list).getAllByTestId("default-badge");
    expect(badges).toHaveLength(1);
    const item = badges[0]?.closest("button");
    expect(item?.textContent).toContain("Ownership map");
    expect(item?.textContent).toContain("Team default");
    // `Save view` action is present in the section header.
    expect(within(saved).getByRole("button", { name: "Save view" })).toBeTruthy();
  });

  it("marks the Team heading's age in the warning style after 24 hours", async () => {
    const stale: TeamViewsData = { ...mockTeamViews("team"), age_s: 25 * 3600 };
    installMockFetch((url) =>
      url.pathname === "/api/team/views" ? { status: 200, body: stale } : undefined,
    );
    renderApp(TEAM);
    const list = await teamList();
    const pulled = within(list).getByTestId("views-pulled");
    expect(pulled.textContent).toBe("pulled 25 h ago");
    expect(pulled.className).toContain("views-stale");
  });

  it("opens a team view when it is picked, with the choice remembered", async () => {
    const { calls } = installMockFetch();
    renderApp(TEAM);
    const list = await teamList();
    fireEvent.click(within(list).getByRole("button", { name: /^Data layer/ }));
    await waitFor(() => expect(window.location.hash).toContain("saved=data-layer"));
    // The pick goes to the explorer's server (a file in its data directory), not to the browser's storage.
    await waitFor(() => expect(calls).toContain('PUT /api/team/last-view {"id":"data-layer"}'));
    expect(
      within(list)
        .getByRole("button", { name: /^Data layer/ })
        .getAttribute("aria-current"),
    ).toBe("true");
  });

  it("renders a name as text, never as markup", async () => {
    const data = mockTeamViews("team");
    const evil = "<img src=x onerror=alert(1)>";
    const hostile: TeamViewsData = {
      ...data,
      views: data.views.map((v) => (v.id === "data-layer" ? { ...v, name: evil } : v)),
    };
    installMockFetch((url) =>
      url.pathname === "/api/team/views" ? { status: 200, body: hostile } : undefined,
    );
    renderApp(TEAM);
    const list = await teamList();
    expect(within(list).getByText(evil)).toBeTruthy();
    expect(list.querySelector("img")).toBeNull();
  });
});

describe("opening on the team default", () => {
  const withTeam = (lastView: string | null = null) =>
    installMockFetch((url) =>
      url.pathname === "/api/team/views"
        ? { status: 200, body: { ...mockTeamViews("team"), last_view: lastView } }
        : undefined,
    );

  it("opens a session that has chosen nothing on the default view", async () => {
    withTeam();
    renderApp("");
    await waitFor(() => expect(window.location.hash).toContain("saved=ownership-map"));
    const list = await teamList();
    expect(
      within(list)
        .getByRole("button", { name: /^Ownership map/ })
        .getAttribute("aria-current"),
    ).toBe("true");
  });

  it("opens on your own last choice in a later session", async () => {
    withTeam("data-layer");
    renderApp("");
    await waitFor(() => expect(window.location.hash).toContain("saved=data-layer"));
  });

  it("falls back to the default when the remembered view is gone", async () => {
    withTeam("deleted-long-ago");
    renderApp("");
    await waitFor(() => expect(window.location.hash).toContain("saved=ownership-map"));
  });

  it("leaves a link that names a view alone", async () => {
    withTeam();
    renderApp("#/project-map?level=workspaces");
    await teamList();
    expect(window.location.hash).not.toContain("saved=");
  });
});

describe("a team view is read-only", () => {
  it("shows the note and Save a personal copy, and the copy is a view of your own that opens", async () => {
    const { calls } = installMockFetch();
    renderApp(`${TEAM}&saved=data-layer`);
    const bar = await screen.findByRole("region", { name: "Team view" });
    expect(within(bar).getByText("Data layer")).toBeTruthy();
    expect(within(bar).getByText("Team view: read-only")).toBeTruthy();
    fireEvent.click(within(bar).getByRole("button", { name: "Save a personal copy" }));
    await waitFor(() =>
      expect(calls.some((c) => c.startsWith("PUT /api/overlay/views/data-layer-copy "))).toBe(true),
    );
    // The new id, not the team view's, and the bar is gone because the open view is now your own.
    await waitFor(() => expect(window.location.hash).toContain("saved=data-layer-copy"));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Team view" })).toBeNull());
    const list = await teamList();
    expect(within(mineOf(list)).getByText("Data layer copy")).toBeTruthy();
  });

  it("moves focus to the opened personal copy in SideNav after Save a personal copy", async () => {
    installMockFetch();
    renderApp(`${TEAM}&saved=data-layer`);
    const bar = await screen.findByRole("region", { name: "Team view" });
    const save = within(bar).getByRole("button", { name: "Save a personal copy" });
    save.focus();
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole("region", { name: "Team view" })).toBeNull());
    const list = await teamList();
    await waitFor(() => {
      const copy = within(mineOf(list)).getByRole("button", { name: /^Data layer copy/ });
      expect(document.activeElement).toBe(copy);
    });
  });

  it("shows no bar for a view of your own", async () => {
    ownView("api-trace", "Api trace");
    installMockFetch();
    renderApp(`${TEAM}&saved=api-trace`);
    await teamList();
    expect(screen.queryByRole("region", { name: "Team view" })).toBeNull();
  });
});

describe("publishing a view or group", () => {
  it("publishes your view, shows the line and the marker, and removes it again", async () => {
    ownView("api-trace", "Api trace");
    const { calls } = installMockFetch();
    renderApp(TEAM);
    const list = await teamList();
    expect(within(list).queryByTestId("published-marker")).toBeNull();
    fireEvent.click(within(list).getByRole("button", { name: "More actions for Api trace" }));
    fireEvent.click(within(list).getByRole("button", { name: "Publish to team" }));
    await waitFor(() => expect(calls).toContain("POST /api/team/views/api-trace/publish {}"));
    await waitFor(() =>
      expect(within(list).getByTestId("views-result").textContent).toBe("Published to team."),
    );
    await waitFor(() => expect(within(list).getByTestId("published-marker")).toBeTruthy());
    // It stays under Your views and is not repeated under Team.
    expect(within(teamGroup(list)).getAllByTestId("team-view-item")).toHaveLength(3);
    expect(within(mineOf(list)).getAllByText("Api trace")).toHaveLength(1);
    fireEvent.click(within(mineOf(list)).getByRole("button", { name: "More actions for Api trace" }));
    expect(within(list).queryByRole("button", { name: "Publish to team" })).toBeNull();
    fireEvent.click(within(list).getByRole("button", { name: "Remove from team" }));
    await waitFor(() => expect(calls).toContain("DELETE /api/team/views/api-trace/publish"));
    await waitFor(() => expect(within(list).queryByTestId("published-marker")).toBeNull());
  });

  it("brings focus back to the row's … button after an action", async () => {
    ownView("api-trace", "Api trace");
    installMockFetch();
    renderApp(TEAM);
    const list = await teamList();
    fireEvent.click(within(list).getByRole("button", { name: "More actions for Api trace" }));
    fireEvent.click(within(list).getByRole("button", { name: "Publish to team" }));
    expect((document.activeElement as HTMLElement).getAttribute("aria-label")).toBe(
      "More actions for Api trace",
    );
    await waitFor(() =>
      expect(within(list).getByTestId("views-result").textContent).toBe("Published to team."),
    );
    expect(list.contains(document.activeElement)).toBe(true);
  });

  it("opens your published view as your own: active in your list, no read-only bar", async () => {
    ownView("api-trace", "Api trace");
    installMockFetch();
    renderApp(TEAM);
    const list = await teamList();
    fireEvent.click(within(list).getByRole("button", { name: "More actions for Api trace" }));
    fireEvent.click(within(list).getByRole("button", { name: "Publish to team" }));
    await waitFor(() => expect(within(list).getByTestId("published-marker")).toBeTruthy());
    fireEvent.click(within(mineOf(list)).getByRole("button", { name: /^Api trace/ }));
    await waitFor(() => expect(window.location.hash).toContain("saved=api-trace"));
    expect(screen.queryByRole("region", { name: "Team view" })).toBeNull();
    expect(
      within(mineOf(list))
        .getByRole("button", { name: /^Api trace/ })
        .getAttribute("aria-current"),
    ).toBe("true");
    expect(within(teamGroup(list)).queryByText("Api trace")).toBeNull();
  });

  it("treats a team view with your view's id but other content as someone else's: both listed, the team's read-only", async () => {
    handleMockOverlayWrite("PUT", "/api/overlay/views/data-layer", { name: "My data layer", spec: SPEC });
    installMockFetch();
    renderApp(`${TEAM}&saved=data-layer`);
    const bar = await screen.findByRole("region", { name: "Team view" });
    expect(within(bar).getByText("Data layer")).toBeTruthy();
    const list = await teamList();
    expect(within(mineOf(list)).getByText("My data layer")).toBeTruthy();
    expect(within(mineOf(list)).queryByTestId("published-marker")).toBeNull();
    expect(within(teamGroup(list)).getByText("Data layer")).toBeTruthy();
    expect(
      within(teamGroup(list))
        .getByRole("button", { name: /^Data layer/ })
        .getAttribute("aria-current"),
    ).toBe("true");
  });

  it("keeps the result lines in the page before any result, empty and visible to a screen reader", async () => {
    installMockFetch();
    renderApp(TEAM);
    const list = await teamList();
    const line = within(list).getByTestId("views-result");
    expect(line.getAttribute("aria-live")).toBe("polite");
    expect(line.textContent).toBe("");
    expect(line.hasAttribute("hidden")).toBe(false);
    const curation = await openCuration();
    const groupLine = within(curation).getByTestId("group-result");
    expect(groupLine.getAttribute("aria-live")).toBe("polite");
    expect(groupLine.textContent).toBe("");
  });

  it("keeps the item as it was and shows the reason when the server refuses", async () => {
    ownView("api-trace", "Api trace");
    installMockFetch();
    // The mock's write handler answers first, so the refusal is put in front of it.
    const mock = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/api/team/views/api-trace/publish")
        ? Promise.resolve(
            new Response(JSON.stringify({ error: "This team does not take new views." }), {
              status: 403,
              headers: { "content-type": "application/json" },
            }),
          )
        : mock(input, init),
    );
    renderApp(TEAM);
    const list = await teamList();
    fireEvent.click(within(list).getByRole("button", { name: "More actions for Api trace" }));
    fireEvent.click(within(list).getByRole("button", { name: "Publish to team" }));
    const line = within(list).getByTestId("views-result");
    await waitFor(() => expect(line.textContent).toBe("This team does not take new views."));
    expect(within(line).getByTestId("views-result-line").getAttribute("data-tone")).toBe("error");
    expect(line.getAttribute("aria-live")).toBe("polite");
    expect(within(list).queryByTestId("published-marker")).toBeNull();
    expect(within(list).getByText("Api trace")).toBeTruthy();
  });

  it("publishes a group of yours, and shows a member's refusal when a team group is removed", async () => {
    handleMockOverlayWrite("PUT", "/api/overlay/groups/invoicing", {
      name: "Invoicing",
      selectors: [{ type: "glob", glob: "apps/api/**" }],
      mayUse: null,
    });
    const { calls } = installMockFetch();
    renderApp(TEAM);
    const curation = await openCuration();
    const own = await within(curation).findByRole("list", { name: "Groups" });
    fireEvent.click(within(own).getByRole("button", { name: "Publish to team" }));
    await waitFor(() => expect(calls).toContain("POST /api/team/groups/invoicing/publish {}"));
    await waitFor(() =>
      expect(within(curation).getByTestId("group-result").textContent).toBe("Published to team."),
    );
    // It stays in your list, marked Published, and is not repeated under Team groups; no shadow note for an equal copy.
    await waitFor(() => expect(within(own).getByTestId("group-published-marker")).toBeTruthy());
    expect(within(own).queryByTestId("shadowed-note")).toBeNull();
    expect(within(own).getByRole("button", { name: "Remove from team" })).toBeTruthy();
    const teamGroups = within(curation).getByRole("list", { name: "Team groups" });
    expect(within(teamGroups).getAllByText("Team group: read-only")).toHaveLength(2);
    const frontend = within(teamGroups).getByText("Frontend").closest("li") as HTMLElement;
    fireEvent.click(within(frontend).getByRole("button", { name: "Remove from team" }));
    await waitFor(() =>
      expect(within(curation).getByTestId("group-result").textContent).toBe(
        "Removing a team group needs an admin.",
      ),
    );
    expect(within(curation).getByTestId("group-result-line").getAttribute("data-tone")).toBe("error");
    expect(within(teamGroups).getAllByText("Team group: read-only")).toHaveLength(2);
  });

  it("keeps focus on a group's publish button while it works (aria-disabled, not disabled) and ignores a second click", async () => {
    handleMockOverlayWrite("PUT", "/api/overlay/groups/invoicing", {
      name: "Invoicing",
      selectors: [{ type: "glob", glob: "apps/api/**" }],
      mayUse: null,
    });
    const { calls } = installMockFetch();
    const mock = globalThis.fetch;
    let release: () => void = () => {};
    const held = new Promise<void>((ok) => {
      release = ok;
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/groups/invoicing/publish")) await held;
      return mock(input, init);
    });
    renderApp(TEAM);
    const curation = await openCuration();
    const own = await within(curation).findByRole("list", { name: "Groups" });
    const button = within(own).getByRole("button", { name: "Publish to team" });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    release();
    await waitFor(() =>
      expect(within(curation).getByTestId("group-result").textContent).toBe("Published to team."),
    );
    expect(calls.filter((c) => c.startsWith("POST /api/team/groups/invoicing/publish"))).toHaveLength(1);
  });

  it("moves focus to the Team groups heading when a removed team group's row goes", async () => {
    installMockFetch();
    renderApp(TEAM);
    const curation = await openCuration();
    const teamGroups = await within(curation).findByRole("list", { name: "Team groups" });
    const row = within(teamGroups).getByText("Data access").closest("li") as HTMLElement;
    const remove = within(row).getByRole("button", { name: "Remove from team" });
    remove.focus();
    fireEvent.click(remove);
    await waitFor(() => expect(within(teamGroups).queryByText("Data access")).toBeNull());
    await waitFor(() =>
      expect(within(curation).getByTestId("group-result").textContent).toBe("Removed from team."),
    );
    expect(document.activeElement?.textContent).toBe("Team groups");
    expect(curation.contains(document.activeElement)).toBe(true);
  });

  it("keeps focus inside the saved views list when a team view's row goes after Remove from team", async () => {
    installMockFetch();
    renderApp(TEAM);
    const list = await teamList();
    fireEvent.click(within(list).getByRole("button", { name: "More actions for Data layer" }));
    const remove = within(list).getByRole("button", { name: "Remove from team" });
    remove.focus();
    fireEvent.click(remove);
    await waitFor(() => expect(within(teamGroup(list)).queryByText("Data layer")).toBeNull());
    await waitFor(() =>
      expect(within(list).getByTestId("views-result").textContent).toBe("Removed from team."),
    );
    expect(list.contains(document.activeElement)).toBe(true);
  });

  it("notes a local group that a team group with other content shadows", async () => {
    handleMockOverlayWrite("PUT", "/api/overlay/groups/frontend", {
      name: "My frontend",
      selectors: [{ type: "glob", glob: "apps/web/src/**" }],
      mayUse: null,
    });
    installMockFetch();
    renderApp(`${TEAM}&sel=${encodeURIComponent("sym:pnpm-turbo:packages/ui/src/button.tsx#Button")}`);
    const curation = await openCuration();
    const own = await within(curation).findByRole("list", { name: "Groups" });
    expect(within(own).getByTestId("shadowed-note").textContent).toBe("shadowed by the team group");
    expect(within(own).queryByTestId("group-published-marker")).toBeNull();
  });

  it("saves a personal copy of a team group with a new id", async () => {
    const { calls } = installMockFetch();
    renderApp(TEAM);
    const curation = await openCuration();
    const teamGroups = await within(curation).findByRole("list", { name: "Team groups" });
    fireEvent.click(
      within(teamGroups).getAllByRole("button", { name: "Save a personal copy" })[0] as HTMLElement,
    );
    await waitFor(() =>
      expect(calls.some((c) => c.startsWith("PUT /api/overlay/groups/data-access-copy "))).toBe(true),
    );
    const body = calls.find((c) => c.startsWith("PUT /api/overlay/groups/data-access-copy ")) ?? "";
    expect(body).not.toContain("origin");
  });
});

describe("without a team cache", () => {
  it("lists only local saved views inline, with no Team heading and no publish items", async () => {
    ownView("api-trace", "Api trace");
    const { calls } = installMockFetch();
    renderApp("#/project-map");
    const saved = await savedSection();
    await waitFor(() => expect(calls.some((c) => c.startsWith("/api/team/views"))).toBe(true));
    expect(within(saved).getByRole("button", { name: /Api trace/ })).toBeTruthy();
    expect(within(saved).getByRole("button", { name: "Save view" })).toBeTruthy();
    expect(within(saved).getByRole("button", { name: "Reset curation…" })).toBeTruthy();
    expect(screen.queryByTestId("team-views-list")).toBeNull();
    expect(screen.queryByText("Team")).toBeNull();
    expect(screen.queryByText("Publish to team")).toBeNull();
    expect(screen.queryByTestId("team-view-bar")).toBeNull();
  });

  it("treats a server without the route as no cache", async () => {
    installMockFetch((url) => (url.pathname === "/api/team/views" ? { status: 404, body: {} } : undefined));
    renderApp("#/project-map");
    const saved = await savedSection();
    expect(within(saved).getByRole("button", { name: "Save view" })).toBeTruthy();
    expect(screen.queryByTestId("team-views-list")).toBeNull();
  });
});
