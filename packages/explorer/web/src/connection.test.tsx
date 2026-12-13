// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { metaFor } from "../mock/fixture.ts";
import { connectionStore } from "./connection.ts";
import { RELOAD_VIEW_EVENT } from "./hooks.ts";
import { refreshStore } from "./refresh.ts";
import { installMockFetch, renderApp } from "./testUtils.tsx";

afterEach(() => {
  refreshStore.reset();
  connectionStore.set(false);
});

describe("the server stops while the page is open", () => {
  it("says so in words, never shows the browser's own error text, and marks the index totals not current", async () => {
    installMockFetch();
    renderApp("#/project-map");
    fireEvent.click(await screen.findByRole("button", { name: "Refresh" }));
    await screen.findByTestId("index-totals");
    expect(screen.getByTestId("index-totals").getAttribute("data-current")).toBe("true");

    // The process is gone: every request now fails the way the browser reports a refused connection.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText(/Refresh failed: The explorer is no longer running/)).toBeTruthy();

    act(() => {
      window.dispatchEvent(new Event(RELOAD_VIEW_EVENT));
    });
    const lost = await screen.findByTestId("connection-lost");
    expect(lost.textContent).toContain("codeplumb map");
    expect(document.body.textContent).not.toContain("Failed to fetch");
    await waitFor(() =>
      expect(screen.getByTestId("index-totals").getAttribute("data-current")).toBe("false"),
    );
    expect(screen.getByTestId("index-totals").textContent).toContain("not current");
  });
});

describe("a repository with no index", () => {
  it("shows a message naming `codeplumb init` instead of an empty canvas", async () => {
    installMockFetch((url) =>
      url.pathname === "/api/meta"
        ? {
            status: 200,
            body: { ...metaFor(null, null), counts: { workspaces: 0, files: 0, symbols: 0, edges: 0 } },
          }
        : undefined,
    );
    renderApp("#/project-map");
    const note = await screen.findByTestId("not-indexed");
    expect(note.textContent).toContain("codeplumb init");
  });
});
