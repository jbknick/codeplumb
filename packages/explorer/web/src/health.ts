// The project map's "Color by" layer: which metric, the five steps and their words. Pure; no React.
import type { HealthMetrics, HealthSnapshot } from "./api.ts";

export const HEALTH_CHOICES = {
  dup_rate: { label: "Duplication", metric: "dup_rate", word: "duplication" },
  crossings: { label: "Crossings", metric: "cross_out", word: "crossings" },
  hubs: { label: "Hubs", metric: "hubs", word: "hubs" },
  max_fan_in: { label: "Largest fan-in", metric: "max_fan_in", word: "largest fan-in" },
} as const satisfies Record<string, { label: string; metric: keyof HealthMetrics; word: string }>;

export type HealthChoice = keyof typeof HEALTH_CHOICES;

export const isHealthChoice = (v: string): v is HealthChoice => Object.hasOwn(HEALTH_CHOICES, v);

/** Share of the theme's accent in each step's fill, lowest first. Text on the highest still reads at 4.5:1. */
export const STEP_MIX = [0.08, 0.18, 0.28, 0.4, 0.52] as const;

/** The upper bounds (`steps - 1` of them) of the quantile steps over `values`; empty with no value. */
export function quantileSteps(values: number[], steps = 5): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return [];
  return Array.from(
    { length: steps - 1 },
    (_, k) => sorted[Math.ceil(((k + 1) * sorted.length) / steps) - 1] as number,
  );
}

/** The step of `value`: how many thresholds lie below it, so ties share a step and equal values are all 0. */
export function stepOf(value: number, thresholds: number[]): number {
  return thresholds.filter((t) => value > t).length;
}

/** A percentage for `dup_rate`, a mean at one decimal, an integer otherwise. */
export function formatMetric(metric: keyof HealthMetrics, value: number): string {
  if (metric === "dup_rate") return `${Number((value * 100).toFixed(1))}%`;
  if (metric === "avg_direct_consumers") return String(Number(value.toFixed(1)));
  return Math.round(value).toLocaleString("en-US");
}

export interface HealthArea {
  id: string;
  name: string;
  step: number;
  /** The value as shown on the badge. */
  text: string;
}

export interface HealthModel {
  choice: HealthChoice;
  areas: HealthArea[];
  /** The range of the values in each step, lowest step first; null for a step with no area. */
  ranges: (string | null)[];
  allEqual: boolean;
}

/** The colored areas among `areas` (the map's workspaces): those with a `workspace` scope of the same id. */
export function healthModel(
  areas: { id: string; name: string }[],
  snapshot: HealthSnapshot,
  choice: HealthChoice,
): HealthModel {
  const { metric } = HEALTH_CHOICES[choice];
  const scopes = new Map(
    snapshot.scopes.filter((s) => s.kind === "workspace").map((s) => [s.id, s.metrics] as const),
  );
  const found = areas.flatMap((a) => {
    const value = scopes.get(a.id)?.[metric];
    return value === undefined ? [] : [{ ...a, value }];
  });
  const values = found.map((a) => a.value);
  const thresholds = quantileSteps(values);
  const stepped = found.map((a) => ({ ...a, step: stepOf(a.value, thresholds) }));
  return {
    choice,
    areas: stepped.map((a) => ({
      id: a.id,
      name: a.name,
      step: a.step,
      text: formatMetric(metric, a.value),
    })),
    ranges: STEP_MIX.map((_, step) => {
      const inStep = stepped.filter((a) => a.step === step).map((a) => a.value);
      if (inStep.length === 0) return null;
      const low = formatMetric(metric, Math.min(...inStep));
      const high = formatMetric(metric, Math.max(...inStep));
      return low === high ? low : `${low} to ${high}`;
    }),
    allEqual: values.length > 0 && values.every((v) => v === values[0]),
  };
}
