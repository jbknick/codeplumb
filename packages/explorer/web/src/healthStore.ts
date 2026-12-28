// The health snapshot behind "Color by": read on demand, shared by the panel, the canvas and the inspector.
import { useEffect, useSyncExternalStore } from "react";
import { api, type HealthSnapshot } from "./api.ts";
import { type HealthChoice, type HealthModel, healthModel } from "./health.ts";
import { useRefresh } from "./refresh.ts";
import { useStore } from "./store.tsx";

export interface HealthState {
  data: HealthSnapshot | null;
  loading: boolean;
  /** The choice whose numbers could not be read, until another is made. */
  failed: HealthChoice | null;
}

const EMPTY: HealthState = { data: null, loading: false, failed: null };
let state = EMPTY;
let inflight: Promise<boolean> | null = null;
/** The refresh generation last asked for, and whether the numbers changed since the request in flight began. */
let asked: number | undefined;
let again = false;
const listeners = new Set<() => void>();

function set(patch: Partial<HealthState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export const healthStore = {
  get: (): HealthState => state,
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  /**
   * Reads the snapshot, one request at a time. `generation` is the refresh the caller has seen: asking again for
   * the same one joins the request in flight; a newer one, or none (after a write), reads once more after it.
   * Resolves false when it could not be read.
   */
  load(generation?: number): Promise<boolean> {
    const changed = generation === undefined || (asked !== undefined && generation !== asked);
    asked = generation ?? asked;
    if (inflight) {
      again ||= changed;
      return inflight;
    }
    set({ loading: true });
    const read = (): Promise<boolean> => {
      again = false;
      return api.health().then(
        (data) => {
          if (again) return read();
          set({ data, loading: false, failed: null });
          return true;
        },
        () => {
          if (again) return read();
          set({ data: null, loading: false });
          return false;
        },
      );
    };
    inflight = read().finally(() => {
      inflight = null;
    });
    return inflight;
  },
  fail(choice: HealthChoice): void {
    set({ failed: choice });
  },
  clearFailure(): void {
    if (state.failed) set({ failed: null });
  },
  /** Tests only. */
  reset(): void {
    inflight = null;
    asked = undefined;
    again = false;
    set(EMPTY);
  },
};

export function useHealthState(): HealthState {
  return useSyncExternalStore(healthStore.subscribe, healthStore.get, healthStore.get);
}

/** The choice in the URL, loading its numbers; None again when they cannot be read. */
export function useHealth(): HealthState & { choice: HealthChoice | null } {
  const { state: app, view, navigate } = useStore();
  const { generation } = useRefresh();
  const health = useHealthState();
  const choice = view === "project-map" ? app.route.health : null;
  const active = choice !== null;
  useEffect(() => {
    if (active) void healthStore.load(generation);
  }, [active, generation]);
  const unread = active && !health.loading && !health.data;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a finished, failed load resets the choice
  useEffect(() => {
    // `get()`: a load this render's effects just started has not reached `health` yet.
    const now = healthStore.get();
    if (!choice || now.loading || now.data) return;
    healthStore.fail(choice);
    navigate({ health: null });
  }, [unread]);
  return { ...health, choice };
}

/** The colors and values of the map's workspaces among `nodes`, or null with None or before the numbers. */
export function useHealthModel(
  nodes: { id: string; kind: string; label: string; shortLabel?: string }[],
): HealthModel | null {
  const { choice, data } = useHealth();
  if (!choice || !data) return null;
  const areas = nodes
    .filter((n) => n.kind === "workspace")
    .map((n) => ({ id: n.id, name: n.shortLabel ?? n.label }));
  return healthModel(areas, data, choice);
}
