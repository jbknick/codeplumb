import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type HealthSnapshot } from "./api.ts";
import { healthStore } from "./healthStore.ts";

const snapshot = (sha: string): HealthSnapshot => ({
  repo: "r",
  sha,
  committed_at: "2027-01-01T00:00:00Z",
  scopes: [],
});

/** `api.health` held open: `answer(n, sha)` settles the nth request. */
function heldHealth() {
  const pending: ((s: HealthSnapshot) => void)[] = [];
  const spy = vi.spyOn(api, "health").mockImplementation(() => new Promise((ok) => pending.push(ok)));
  return { spy, answer: (n: number, sha: string) => pending[n]?.(snapshot(sha)) };
}

afterEach(() => {
  healthStore.reset();
  vi.restoreAllMocks();
});

describe("healthStore.load", () => {
  it("makes one request for callers that saw the same refresh", async () => {
    const { spy, answer } = heldHealth();
    const done = healthStore.load(0);
    void healthStore.load(0);
    answer(0, "a");
    await done;
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a refresh", 1],
    ["a write", undefined],
  ])("reads again after %s during a load in flight", async (_, generation) => {
    const { spy, answer } = heldHealth();
    const done = healthStore.load(0);
    void healthStore.load(generation);
    answer(0, "old");
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(healthStore.get()).toMatchObject({ data: null, loading: true });
    answer(1, "new");
    expect(await done).toBe(true);
    expect(healthStore.get()).toMatchObject({ data: { sha: "new" }, loading: false });
  });
});
