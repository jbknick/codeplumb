// The Plan layer's state (spec section 11): the estimates of this machine's overlay and the one that is open. A tiny
// store like `teamStore`, because the toggle, the panel and the map canvas sit in different parts of the React tree.
import { useSyncExternalStore } from "react";
import {
  ApiError,
  type AreaEntry,
  api,
  type EstimateDetail,
  type EstimateState,
  type EstimateSummary,
} from "../api.ts";
import { TOO_MANY } from "./planModel.ts";

export interface PlanLayerState {
  /** `GET /api/estimates`; null before it has loaded or when the request failed (the switch is hidden then). */
  list: EstimateSummary[] | null;
  /** The layer is switched on (off by default). */
  on: boolean;
  detail: EstimateDetail | null;
  /** Shown inline in the panel: a refused 41st node or a failed request. */
  error: string | null;
}

const INITIAL: PlanLayerState = { list: null, on: false, detail: null, error: null };
let state: PlanLayerState = INITIAL;
const listeners = new Set<() => void>();

function set(patch: Partial<PlanLayerState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

/** The newest read or write of the open estimate: an older answer that arrives late is dropped. */
let newest = 0;
/** Writes run one after another, so each starts from the area the one before it saved. */
let writes: Promise<unknown> = Promise.resolve();

const messageOf = (err: unknown): string => {
  const message = err instanceof Error ? err.message : String(err);
  return message === "area_too_large" ? TOO_MANY : message;
};

function withSummary(detail: EstimateDetail): EstimateSummary[] | null {
  const { plan_id, state: s, area } = detail.estimate;
  return (
    state.list?.map((e) => (e.plan_id === plan_id ? { ...e, state: s, area_total: area.length } : e)) ?? null
  );
}

export const estimateStore = {
  get: (): PlanLayerState => state,
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  async load(): Promise<void> {
    try {
      set({ list: (await api.estimates()).estimates });
    } catch {
      set({ list: null, on: false, detail: null });
    }
  },
  setOn: (on: boolean) => set({ on, error: null }),
  async open(planId: string): Promise<void> {
    const mine = ++newest;
    if (state.detail?.estimate.plan_id !== planId) set({ detail: null, error: null });
    try {
      const detail = await api.estimate(planId);
      if (mine === newest) set({ detail, error: null });
    } catch (err) {
      if (mine !== newest) return;
      const gone = err instanceof ApiError && err.status === 404;
      set({ detail: null, error: gone ? "This estimate is not on this machine." : messageOf(err) });
    }
  },
  /** Saves a changed area or state of the open estimate. */
  edit(change: (area: AreaEntry[]) => AreaEntry[], next: EstimateState): Promise<void> {
    const planId = state.detail?.estimate.plan_id;
    const run = writes.then(async () => {
      const current = state.detail?.estimate;
      if (!current || current.plan_id !== planId) return;
      const mine = ++newest;
      try {
        const detail = await api.putEstimate(current.plan_id, { area: change(current.area), state: next });
        if (mine === newest) set({ detail, error: null, list: withSummary(detail) });
      } catch (err) {
        if (mine === newest) set({ error: messageOf(err) });
      }
    });
    writes = run;
    return run;
  },
  /** Tests only. */
  reset(): void {
    state = INITIAL;
    newest = 0;
    writes = Promise.resolve();
    for (const l of listeners) l();
  },
};

export function usePlanLayer(): PlanLayerState {
  return useSyncExternalStore(estimateStore.subscribe, estimateStore.get, estimateStore.get);
}
