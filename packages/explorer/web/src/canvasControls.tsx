import { createContext, type ReactNode, useContext, useEffect, useRef, useSyncExternalStore } from "react";

export type RendererMode = "graph" | "list";

export interface RendererControls {
  mode: RendererMode;
  canGraph: boolean;
  setMode: (next: RendererMode) => void;
}

export interface CameraActions {
  zoomIn?: () => void;
  zoomOut?: () => void;
  fit?: () => void;
  fitLabel?: string;
  relayout?: () => void;
  relayoutTitle?: string;
  /** Optional control rendered at the start of CameraBar (e.g. Team layer toggle or Pause life). */
  extra?: ReactNode;
  /** Primary legend rendered inside ViewportBar's floating Key popover. */
  legend?: ReactNode;
  /** When true (e.g. zoomed in past fit), ViewportBar automatically closes the Key popover. */
  foldKey?: boolean;
  /** Optional layout/debug status text shown in ViewportBar. */
  status?: string | null;
}

export interface CanvasControlsSnapshot {
  renderer: RendererControls | null;
  camera: CameraActions | null;
  /** Secondary overlay legend (e.g. ReviewLegend from ReviewCanvas wrapping a child map canvas). */
  overlayLegend: ReactNode;
}

interface ControlsStore {
  get(): CanvasControlsSnapshot;
  subscribe(listener: () => void): () => void;
  setRenderer(next: RendererControls | null): void;
  setCamera(next: CameraActions | null): void;
  setOverlayLegend(next: ReactNode): void;
}

function createControlsStore(): ControlsStore {
  let state: CanvasControlsSnapshot = { renderer: null, camera: null, overlayLegend: null };
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const l of listeners) l();
  };
  return {
    get: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    setRenderer: (renderer) => {
      state = { ...state, renderer };
      emit();
    },
    setCamera: (camera) => {
      state = { ...state, camera };
      emit();
    },
    setOverlayLegend: (overlayLegend) => {
      state = { ...state, overlayLegend };
      emit();
    },
  };
}

const CanvasControlsContext = createContext<ControlsStore | null>(null);

export function CanvasControlsProvider({ children }: { children: ReactNode }) {
  const storeRef = useRef<ControlsStore | null>(null);
  if (storeRef.current === null) storeRef.current = createControlsStore();
  return <CanvasControlsContext.Provider value={storeRef.current}>{children}</CanvasControlsContext.Provider>;
}

const EMPTY: CanvasControlsSnapshot = { renderer: null, camera: null, overlayLegend: null };
const noopSubscribe = () => () => {};

export function useCanvasControls(): CanvasControlsSnapshot {
  const store = useContext(CanvasControlsContext);
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.get : () => EMPTY,
    () => EMPTY,
  );
}

export function useHasCanvasControlsProvider(): boolean {
  return useContext(CanvasControlsContext) !== null;
}

/** Registers Graph/List renderer controls from `CanvasHost` into the bottom-left `ViewportBar`. */
export function useRegisterRenderer(renderer: RendererControls | null): void {
  const store = useContext(CanvasControlsContext);
  useEffect(() => {
    if (!store) return;
    store.setRenderer(renderer);
  }, [store, renderer]);
  useEffect(
    () => () => {
      store?.setRenderer(null);
    },
    [store],
  );
}

/** Registers camera actions, legend, and status from the active canvas into the floating HUD bars. */
export function useRegisterCamera(camera: CameraActions | null): void {
  const store = useContext(CanvasControlsContext);
  useEffect(() => {
    if (!store) return;
    store.setCamera(camera);
  }, [store, camera]);
  useEffect(
    () => () => {
      store?.setCamera(null);
    },
    [store],
  );
}

/** Registers a wrapper overlay legend (e.g. `ReviewLegend` in `ReviewCanvas`) into the `Key` popover. */
export function useRegisterOverlayLegend(legend: ReactNode): void {
  const store = useContext(CanvasControlsContext);
  useEffect(() => {
    if (!store) return;
    store.setOverlayLegend(legend);
  }, [store, legend]);
  useEffect(
    () => () => {
      store?.setOverlayLegend(null);
    },
    [store],
  );
}
