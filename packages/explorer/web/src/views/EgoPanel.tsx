import { UnfoldLessIcon, UnfoldMoreIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useId, useMemo } from "react";
import type { GraphNode } from "../api.ts";
import { weightOf, workspaceRanks } from "../canvas/bowtieLayout.ts";
import { Button } from "../components/ui/button.tsx";
import { Checkbox } from "../components/ui/checkbox.tsx";
import { isFileId } from "../ids.ts";
import type { FilterPanelProps } from "../slots.ts";
import { currentScheme } from "../theme.ts";
import { workspaceColorAt } from "../workspacePalette.ts";
import {
  describeSide,
  EGO_MAX_NODES,
  expandedIds,
  summarizeEgo,
  withExpanded,
  workspaceShortNames,
} from "./egoGroups.ts";
import { getBool, getList, setBool, setList } from "./filterUtils.ts";

export const DEFAULT_HOPS = 2;

const EDGE_KINDS: { id: string; label: string; hint: string }[] = [
  { id: "calls", label: "Calls", hint: "A function calling another function" },
  { id: "renders", label: "Renders", hint: "A component rendering another component" },
  { id: "uses_hook", label: "Uses hook", hint: "A component or hook using a hook" },
  { id: "imports", label: "Imports", hint: "A file importing another file" },
];

/** The server's default connection types: file imports for a file, everything else for a function. */
export function defaultEdgeKinds(focus: string | null): string[] {
  return (focus ? isFileId(focus) : false) ? ["imports"] : ["calls", "renders", "uses_hook"];
}

/** Scrolls and zooms the ego canvas to a node (the canvas listens for this event). */
function zoomCanvasTo(id: string): void {
  document
    .querySelector('[data-testid="graph-canvas"]')
    ?.dispatchEvent(new CustomEvent("codeplumb:zoom-to", { detail: { id } }));
}

function GroupsSection({
  nodes,
  filters,
  onFiltersChange,
}: Pick<FilterPanelProps, "nodes" | "filters" | "onFiltersChange">) {
  const summary = useMemo(() => summarizeEgo(nodes), [nodes]);
  const ranks = useMemo(() => workspaceRanks(nodes), [nodes]);
  const scheme = currentScheme();
  const expanded = expandedIds(filters);
  const { groups } = summary;
  if (groups.length === 0 && expanded.length === 0) return null;
  const collapsed = groups.filter((g) => !g.expanded);
  const tooMany = summary.nodesIfAllExpanded > EGO_MAX_NODES;
  const dot = (g: GraphNode) => {
    const rank = g.workspace ? ranks.get(g.workspace) : undefined;
    return rank === undefined ? "var(--muted)" : workspaceColorAt(rank, scheme);
  };
  const toggle = (g: GraphNode) =>
    onFiltersChange(
      withExpanded(filters, g.expanded ? expanded.filter((x) => x !== g.id) : [...expanded, g.id]),
    );
  return (
    <section className="filter-group" aria-label="Groups">
      <h3>Groups</h3>
      <p className="muted">
        Large sides are grouped by workspace, then folder, then file. Click a group to open it.
      </p>
      <div className="group-actions">
        <Button
          variant="outline"
          disabled={collapsed.length === 0 || tooMany}
          title={
            tooMany
              ? `Opening every group would show ${summary.nodesIfAllExpanded} nodes, over the limit of ${EGO_MAX_NODES}.`
              : "Show every member of every group"
          }
          onClick={() => onFiltersChange(withExpanded(filters, [...expanded, ...collapsed.map((g) => g.id)]))}
        >
          <HugeiconsIcon icon={UnfoldMoreIcon} size={14} aria-hidden="true" />
          Expand all
        </Button>
        <Button
          variant="outline"
          disabled={expanded.length === 0}
          onClick={() => onFiltersChange(withExpanded(filters, []))}
        >
          <HugeiconsIcon icon={UnfoldLessIcon} size={14} aria-hidden="true" />
          Collapse all
        </Button>
      </div>
      {tooMany && collapsed.length > 0 && (
        <p className="muted" role="note">
          Too many to show at once ({summary.nodesIfAllExpanded.toLocaleString("en-US")} nodes, limit{" "}
          {EGO_MAX_NODES}). Open groups one at a time.
        </p>
      )}
      <ul className="group-list">
        {groups.map((g) => (
          <li key={g.id}>
            <button type="button" className="group-row" title={g.label} onClick={() => zoomCanvasTo(g.id)}>
              <span className="kind-dot" style={{ background: dot(g) }} aria-hidden="true" />
              <span className="group-name">{g.label}</span>
              <span className="group-count">{g.stats?.members ?? g.size}</span>
            </button>
            <button
              type="button"
              className="link-btn group-toggle"
              aria-label={`${g.expanded ? "Collapse" : "Expand"} ${g.label}`}
              aria-expanded={Boolean(g.expanded)}
              onClick={() => toggle(g)}
            >
              {g.expanded ? "Collapse" : "Expand"}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function WorkspaceKey({ nodes }: { nodes: FilterPanelProps["nodes"] }) {
  const ranks = useMemo(() => workspaceRanks(nodes), [nodes]);
  const names = useMemo(() => workspaceShortNames([...ranks.keys()]), [ranks]);
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of nodes)
      if (n.workspace && n.side !== "focus") m.set(n.workspace, (m.get(n.workspace) ?? 0) + weightOf(n));
    return m;
  }, [nodes]);
  // Only workspaces that have callers or callees (the focus's own is not colored).
  const rows = [...ranks]
    .filter(([id]) => (counts.get(id) ?? 0) > 0)
    .sort((a, b) => (counts.get(b[0]) ?? 0) - (counts.get(a[0]) ?? 0) || (a[0] < b[0] ? -1 : 1));
  if (rows.length < 2) return null;
  const scheme = currentScheme();
  return (
    <section className="filter-group" aria-label="Workspace colors">
      <h3>Colors</h3>
      <ul className="group-list">
        {rows.map(([id, rank]) => (
          <li key={id}>
            <span className="group-row is-static" title={id}>
              <span
                className="kind-dot"
                style={{ background: workspaceColorAt(rank, scheme) }}
                aria-hidden="true"
              />
              <span className="group-name">{names.get(id) ?? id}</span>
              <span className="group-count">{counts.get(id) ?? 0}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function EgoPanel({ nodes, filters, onFiltersChange, route, onRouteChange }: FilterPanelProps) {
  const sliderId = useId();
  const focus = route?.focus ?? null;
  const hops = route?.hops ?? DEFAULT_HOPS;
  const defaults = defaultEdgeKinds(focus);
  const kinds = getList(filters, "edgeKinds") ?? defaults;
  const centre = nodes.find((n) => n.side === "focus");
  const summary = useMemo(() => summarizeEgo(nodes), [nodes]);

  const setKind = (id: string, on: boolean) => {
    const next = on ? [...new Set([...kinds, id])] : kinds.filter((k) => k !== id);
    if (next.length === 0) return; // at least one connection type must stay on
    onFiltersChange(setList(filters, "edgeKinds", next, defaults));
  };

  return (
    <div className="filter-panel" data-view="ego">
      <section className="filter-group" aria-label="Centered on">
        <h3>Centered on</h3>
        {focus ? (
          <>
            <p className="focus-name">{centre?.label ?? focus}</p>
            {centre && (
              <div className="ego-summary">
                <p className="ego-line">{describeSide(summary.callers, "caller", "callers")}</p>
                <p className="ego-line">{describeSide(summary.callees, "callee", "callees")}</p>
                <p className="muted">
                  within {hops} {hops === 1 ? "step" : "steps"}
                </p>
              </div>
            )}
            {centre && nodes.length === 1 && (
              <p className="notice">
                Nothing is connected within {hops} {hops === 1 ? "step" : "steps"} for the selected connection
                types. Try more steps or turn on more connection types.
              </p>
            )}
            <p className="muted">Search (Cmd/Ctrl+K) to center on a different function.</p>
          </>
        ) : (
          <p className="muted">Nothing chosen yet. Search for a function to begin.</p>
        )}
      </section>

      <GroupsSection nodes={nodes} filters={filters} onFiltersChange={onFiltersChange} />
      <WorkspaceKey nodes={nodes} />

      <section className="filter-group" aria-label="How far">
        <h3>How far to look</h3>
        <label htmlFor={sliderId} className="slider-label">
          <span>Steps away</span>
          <output htmlFor={sliderId}>{hops}</output>
        </label>
        <input
          id={sliderId}
          type="range"
          min={1}
          max={4}
          step={1}
          value={hops}
          aria-valuetext={`${hops} ${hops === 1 ? "step" : "steps"}`}
          onChange={(e) => {
            const n = Number(e.target.value);
            onRouteChange?.({ hops: n === DEFAULT_HOPS ? null : n });
          }}
        />
        <p className="muted">1 shows direct callers and callees only.</p>
      </section>

      <section className="filter-group" aria-label="Connection types">
        <h3>Connection types</h3>
        {EDGE_KINDS.map((k) => (
          <label className="check" key={k.id} title={k.hint}>
            <Checkbox
              checked={kinds.includes(k.id)}
              disabled={kinds.length === 1 && kinds.includes(k.id)}
              onCheckedChange={(checked) => setKind(k.id, checked)}
            />
            <span className="check-label">{k.label}</span>
          </label>
        ))}
      </section>

      <section className="filter-group" aria-label="Certainty">
        <h3>Certainty</h3>
        <label className="check" title="Hide links that CodePlumb could only guess at">
          <Checkbox
            checked={getBool(filters, "highConfidence", false)}
            onCheckedChange={(checked) => onFiltersChange(setBool(filters, "highConfidence", checked, false))}
          />
          <span className="check-label">High confidence only</span>
        </label>
      </section>
    </div>
  );
}
