import { describe, expect, it } from "vitest";
import type { HealthMetrics, HealthSnapshot } from "./api.ts";
import { formatMetric, healthModel, quantileSteps, stepOf } from "./health.ts";

const stepsOf = (values: number[]) => values.map((v) => stepOf(v, quantileSteps(values)));

describe("quantileSteps and stepOf", () => {
  it("spreads five distinct values over five steps", () => {
    expect(quantileSteps([5, 1, 3, 2, 4])).toEqual([1, 2, 3, 4]);
    expect(stepsOf([5, 1, 3, 2, 4])).toEqual([4, 0, 2, 1, 3]);
  });

  it("gives ties one step", () => {
    const steps = stepsOf([2, 2, 2, 7, 9]);
    expect(steps.slice(0, 3)).toEqual([0, 0, 0]);
    expect(steps[4]).toBeGreaterThan(steps[3] as number);
  });

  it("puts equal values, and a single value, in the lowest step", () => {
    expect(stepsOf([3, 3, 3, 3])).toEqual([0, 0, 0, 0]);
    expect(stepsOf([42])).toEqual([0]);
    expect(quantileSteps([])).toEqual([]);
  });
});

describe("formatMetric", () => {
  it("writes a percentage for dup_rate and integers otherwise", () => {
    expect(formatMetric("dup_rate", 0.042)).toBe("4.2%");
    expect(formatMetric("dup_rate", 0)).toBe("0%");
    expect(formatMetric("cross_out", 1700)).toBe("1,700");
    expect(formatMetric("avg_direct_consumers", 3.4166)).toBe("3.4");
  });
});

describe("healthModel", () => {
  const snapshot: HealthSnapshot = {
    repo: "r",
    sha: "a",
    committed_at: "2027-01-01T00:00:00Z",
    scopes: [
      { kind: "workspace", id: "ws:a", metrics: { hubs: 2 } as HealthMetrics },
      { kind: "group", id: "ws:b", metrics: { hubs: 9 } as HealthMetrics },
    ],
  };
  const areas = [
    { id: "ws:a", name: "a" },
    { id: "ws:b", name: "b" },
  ];

  it("leaves out an area with no workspace scope", () => {
    const model = healthModel(areas, snapshot, "hubs");
    expect(model.areas).toEqual([{ id: "ws:a", name: "a", step: 0, text: "2" }]);
    expect(model.ranges).toEqual(["2", "none", "none", "none", "none"]);
    expect(model.allEqual).toBe(true);
  });
});
