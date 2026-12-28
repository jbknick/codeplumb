// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { healthStore, useHealthModel } from "../healthStore.ts";
import { StoreProvider, useStore } from "../store.tsx";
import { installMockFetch } from "../testUtils.tsx";
import { HealthOverlay } from "./HealthOverlay.tsx";
import { ProjectMapPanel } from "./ProjectMapPanel.tsx";

const WORKSPACES = ["web", "api", "ui", "db", "utils"].map((name) => ({
  id: `ws:@acme/${name}`,
  kind: "workspace",
  label: `@acme/${name}`,
  shortLabel: name,
  size: 1,
}));

/** The panel and what the canvas lays over the map, as the app pairs them (jsdom has no canvas). */
function Map_() {
  const { state, navigate } = useStore();
  const model = useHealthModel(WORKSPACES);
  return (
    <>
      <ProjectMapPanel
        viewId="project-map"
        nodes={WORKSPACES}
        edges={[]}
        filters={state.route.filters}
        onFiltersChange={() => {}}
        route={state.route}
        onRouteChange={navigate}
      />
      <HealthOverlay model={model} />
    </>
  );
}

const show = () => {
  window.location.hash = "#/project-map";
  render(
    <StoreProvider>
      <Map_ />
    </StoreProvider>,
  );
  return screen.getByLabelText("Color by") as HTMLSelectElement;
};
const badges = () => within(screen.getByRole("list", { name: "Health values" })).queryAllByRole("listitem");

afterEach(() => healthStore.reset());

describe("Color by on the project map", () => {
  it("shows the legend and a badge per workspace for Duplication, and neither for None", async () => {
    installMockFetch();
    const select = show();
    expect(badges()).toHaveLength(0);
    fireEvent.change(select, { target: { value: "dup_rate" } });
    const legend = await screen.findByRole("complementary", { name: "Duplication legend" });
    expect(within(legend).getAllByRole("listitem")).toHaveLength(5);
    expect(badges()).toHaveLength(WORKSPACES.length);
    expect(badges()[0]?.textContent).toMatch(/^\w+, duplication [\d.]+%$/);
    expect(window.location.hash).toContain("health=dup_rate");

    fireEvent.change(select, { target: { value: "none" } });
    await waitFor(() => expect(screen.queryByRole("complementary", { name: /legend/ })).toBeNull());
    await waitFor(() => expect(badges()).toHaveLength(0));
  });

  it("returns to None with a message when the numbers cannot be read, and reads them on Try again", async () => {
    let broken = true;
    installMockFetch((url) =>
      url.pathname === "/api/health" && broken
        ? { status: 500, body: { error: "Internal error" } }
        : undefined,
    );
    const select = show();
    fireEvent.change(select, { target: { value: "hubs" } });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Health numbers could not be read.");
    expect(select.value).toBe("none");
    expect(badges()).toHaveLength(0);

    broken = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await screen.findByRole("complementary", { name: "Hubs legend" });
    expect(select.value).toBe("hubs");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
