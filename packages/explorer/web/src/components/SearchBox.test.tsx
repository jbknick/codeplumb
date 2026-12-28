// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SearchBox } from "./SearchBox.tsx";

vi.mock("../store.tsx", () => ({
  useStore: () => ({ selectNode: () => {}, focusOn: () => {}, view: "project-map" }),
}));
vi.mock("../hooks.ts", () => {
  const none = { data: [], loading: false, error: null };
  return { useSearchHits: () => none };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** The search box with focus and a query, so the list is open. */
function openList() {
  const view = render(<SearchBox />);
  const box = screen.getByRole("combobox", { name: "Search symbols" });
  act(() => box.focus());
  fireEvent.change(box, { target: { value: "zz" } });
  expect(screen.getByRole("listbox")).toBeTruthy();
  return { ...view, box };
}

describe("SearchBox closing on blur", () => {
  it("closes the list shortly after the box loses focus", () => {
    const { box } = openList();
    act(() => box.blur());
    act(() => vi.advanceTimersByTime(120));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("keeps the list open when focus comes back before it closes", () => {
    const { box } = openList();
    act(() => box.blur());
    act(() => vi.advanceTimersByTime(60));
    act(() => box.focus());
    act(() => vi.advanceTimersByTime(200));
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("leaves no timer behind when it is unmounted", () => {
    const { box, unmount } = openList();
    act(() => box.blur());
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
