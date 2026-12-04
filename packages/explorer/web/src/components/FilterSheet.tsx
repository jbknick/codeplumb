import { Cancel01Icon, FilterHorizontalIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { Filters, GraphEdge, GraphNode, ViewData } from "../api.ts";
import type { Route } from "../route.ts";
import { getFilterPanel } from "../slots.ts";
import { KINDS } from "../theme.ts";
import { CurationPanel } from "./CurationPanel.tsx";
import { GlassSurface } from "./GlassSurface.tsx";
import { Button } from "./ui/button.tsx";

export interface FilterSheetProps {
  open: boolean;
  onClose: () => void;
  viewId: string | null;
  nodes: GraphNode[];
  edges: GraphEdge[];
  data?: ViewData | null;
  filters: Filters;
  onFiltersChange: (filters: Filters) => void;
  route?: Route;
  onRouteChange?: (patch: Partial<Route>) => void;
}

/**
 * Floating right-anchored Liquid Glass Filters sheet (`24px` radius, anchored below CommandBar):
 * hosts the active view's registered filter panel, CurationPanel (except on `map-3d`), and kind legend.
 */
export function FilterSheet({
  open,
  onClose,
  viewId,
  nodes,
  edges,
  data,
  filters,
  onFiltersChange,
  route,
  onRouteChange,
}: FilterSheetProps) {
  if (!open) return null;

  const Panel = viewId ? getFilterPanel(viewId) : null;
  const showKindLegend =
    viewId !== "ego" &&
    viewId !== "map-3d" &&
    viewId !== "duplicates" &&
    viewId !== "review" &&
    ((viewId !== "project-map" && viewId !== "slices") || route?.level === "symbols");

  return (
    <GlassSurface
      as="aside"
      variant="panel"
      id="filters-sheet"
      className="filter-sheet"
      aria-label="Filters"
      data-testid="filters-sheet"
    >
      <div className="filter-sheet-head">
        <h2 className="panel-title">
          <HugeiconsIcon icon={FilterHorizontalIcon} size={14} aria-hidden="true" />
          Filters
        </h2>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          aria-label="Close filters"
          title="Close filters"
        >
          <HugeiconsIcon icon={Cancel01Icon} size={15} aria-hidden="true" />
        </Button>
      </div>
      <div className="filter-sheet-body">
        {Panel && viewId ? (
          <Panel
            viewId={viewId}
            nodes={nodes}
            edges={edges}
            data={data}
            filters={filters}
            onFiltersChange={onFiltersChange}
            route={route}
            onRouteChange={onRouteChange}
          />
        ) : (
          <p className="muted">This view has no filters.</p>
        )}
        {/* The 3D map's panel is sized to fit its own list cleanly, so CurationPanel is omitted there. */}
        {viewId !== "map-3d" && <CurationPanel data={data} />}
        {showKindLegend && (
          <>
            <h2 className="panel-title legend-title">Legend</h2>
            <ul className="legend">
              {KINDS.map((kind) => (
                <li key={kind}>
                  <span
                    className="kind-dot"
                    style={{ background: `var(--kind-${kind})` }}
                    aria-hidden="true"
                  />
                  {kind}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </GlassSurface>
  );
}
