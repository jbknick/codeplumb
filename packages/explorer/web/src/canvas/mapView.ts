// Tiny store shared by the project map's left panel and its canvas, which sit in different parts of the React
// tree: whether declared-only dependencies are drawn, and the workspace row the pointer is over in the panel.
import { useSyncExternalStore } from "react";

export interface MapViewState {
  /** Draw links that only come from package.json `depends_on` (no imports). Off by default. */
  showDeclared: boolean;
  /** Workspace id under the pointer in the left panel; the canvas shows its links in full. */
  hoverWorkspace: string | null;
  /** "api › agreement": the workspace and folder at the center of the canvas while it is zoomed in, else null. */
  zoomedInto: string | null;
  /** Draw big monorepos as subsystems: containers per folder, families of workspaces as one box (`subsystems.ts`). */
  subsystems: boolean;
  /** Cluster ids drawn as their member workspaces. */
  expanded: ReadonlySet<string>;
  /** Blast radius: only the selected node's workspace and the workspaces that depend on it. */
  affectedOnly: boolean;
  /** The node the blast radius is for: the last selected node, kept when the inspector closes. */
  affectedTarget: string | null;
  /** How far the blast radius reaches: 1 (direct dependents), 2, or 0 (no limit). */
  affectedHops: number;
  /** Draw every box-to-box link, not only the heaviest of each box (`thinLinks`). */
  allLinks: boolean;
}

let state: MapViewState = {
  showDeclared: false,
  hoverWorkspace: null,
  zoomedInto: null,
  subsystems: true,
  expanded: new Set(),
  affectedOnly: false,
  affectedHops: 1,
  affectedTarget: null,
  allLinks: false,
};
const listeners = new Set<() => void>();

function set(patch: Partial<MapViewState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export const mapView = {
  get: (): MapViewState => state,
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  setShowDeclared: (showDeclared: boolean) => set({ showDeclared }),
  setHoverWorkspace: (hoverWorkspace: string | null) => set({ hoverWorkspace }),
  setSubsystems: (subsystems: boolean) => set({ subsystems }),
  toggleExpanded(id: string) {
    const expanded = new Set(state.expanded);
    if (expanded.has(id)) expanded.delete(id);
    else expanded.add(id);
    set({ expanded });
  },
  collapseAll: () => set({ expanded: new Set() }),
  setAffectedOnly: (affectedOnly: boolean) => set({ affectedOnly }),
  setAffectedTarget: (affectedTarget: string | null) => {
    if (state.affectedTarget !== affectedTarget) set({ affectedTarget });
  },
  setAffectedHops: (affectedHops: number) => set({ affectedHops }),
  setAllLinks: (allLinks: boolean) => set({ allLinks }),
  setZoomedInto: (zoomedInto: string | null) => {
    if (state.zoomedInto !== zoomedInto) set({ zoomedInto });
  },
};

export function useMapView(): MapViewState {
  return useSyncExternalStore(mapView.subscribe, mapView.get, mapView.get);
}
