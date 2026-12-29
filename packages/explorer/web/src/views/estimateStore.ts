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
  /** Edits not yet saved: the picker waits for them. */
  pending: number;
}

const INITIAL: PlanLayerState = { list: null, on: false, detail: null, error: null, pending: 0 };
let state: PlanLayerState = INITIAL;
const listeners = new Set<() => void>();

function set(patch: Partial<PlanLayerState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export const NOT_INDEXED = "That node is no longer in the index, so it was not added.";
export const CHANGED = "This estimate changed since it was read. Check it, then try again.";

/** The newest read asked for: an older answer that arrives late is dropped. */
let newest = 0;
/** How often the open estimate was found changed by someone else. An edit made before such a change is not sent. */
let changes = 0;
/** Reads and writes run one after another, so each write starts from what the one before it saved. */
let queue: Promise<unknown> = Promise.resolve();
function enqueue(task: () => Promise<void>): Promise<void> {
  const run = queue.then(task);
  queue = run;
  return run;
}

const messageOf = (err: unknown): string => {
  const message = err instanceof Error ? err.message : String(err);
  if (message === "area_too_large") return TOO_MANY;
  return message === "not_in_index" ? NOT_INDEXED : message;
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
  /** Reads the list again, for the picker; a failure keeps the one there is. */
  async relist(): Promise<void> {
    try {
      set({ list: (await api.estimates()).estimates });
    } catch {
      // The next focus or refresh tries again.
    }
  },
  setOn: (on: boolean) => set({ on, error: null }),
  /** Reads an estimate. One that is open already stays on screen until the answer differs from it. */
  open(planId: string): Promise<void> {
    const mine = ++newest;
    if (state.detail?.estimate.plan_id !== planId) set({ detail: null, error: null });
    return enqueue(async () => {
      try {
        const detail = await api.estimate(planId);
        const before = state.detail;
        if (mine !== newest || JSON.stringify(before) === JSON.stringify(detail)) return;
        if (before && before.version !== detail.version) changes++;
        set({ detail, error: null, list: withSummary(detail) });
      } catch (err) {
        if (mine !== newest) return;
        const gone = err instanceof ApiError && err.status === 404;
        if (gone) set({ detail: null, error: "This estimate is not on this machine." });
        else set({ error: messageOf(err) });
      }
    });
  },
  /** Saves a changed area or state of the open estimate, as long as it is still the one the user saw. */
  edit(change: (area: AreaEntry[]) => AreaEntry[], next: EstimateState): Promise<void> {
    const planId = state.detail?.estimate.plan_id;
    const seen = changes;
    set({ pending: state.pending + 1 });
    const saved = enqueue(async () => {
      const current = state.detail;
      if (!current || current.estimate.plan_id !== planId) return;
      if (seen !== changes) return set({ error: CHANGED });
      const stillOpen = () => state.detail?.estimate.plan_id === planId;
      try {
        const detail = await api.putEstimate(current.estimate.plan_id, {
          area: change(current.estimate.area),
          state: next,
          version: current.version,
        });
        if (stillOpen()) set({ detail, error: null, list: withSummary(detail) });
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 409)) {
          if (stillOpen()) set({ error: messageOf(err) });
          return;
        }
        // Someone else saved it first: show what is there now, and drop the edits made against the old one.
        changes++;
        const detail = (await api.estimate(current.estimate.plan_id).catch(() => null)) ?? current;
        if (stillOpen()) set({ detail, error: CHANGED, list: withSummary(detail) });
      }
    });
    return saved.finally(() => set({ pending: Math.max(0, state.pending - 1) }));
  },
  /** Tests only. */
  reset(): void {
    state = INITIAL;
    newest = 0;
    changes = 0;
    queue = Promise.resolve();
    for (const l of listeners) l();
  },
};

export function usePlanLayer(): PlanLayerState {
  return useSyncExternalStore(estimateStore.subscribe, estimateStore.get, estimateStore.get);
}
