import {
  Alert02Icon,
  ArrowDown01Icon,
  FilterHorizontalIcon,
  Loading03Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { GraphNode, Meta, ViewData } from "../api.ts";
import { readStyle } from "../canvas3d/ui.ts";
import { refreshStore, useRefresh } from "../refresh.ts";
import type { Route } from "../route.ts";
import { useStore } from "../store.tsx";
import { getBool, getList } from "../views/filterUtils.ts";
import { GlassButton, GlassDivider, GlassSurface } from "./GlassSurface.tsx";
import { SearchBox } from "./SearchBox.tsx";
import { Badge } from "./ui/badge.tsx";

const LEVEL_NAMES: Record<string, string> = {
  repos: "Repos",
  workspaces: "Workspaces",
  dirs: "Folders",
  files: "Files",
  symbols: "Functions",
};

const STYLE_NAMES: Record<string, string> = {
  settlements: "Settlements",
  city: "City",
  islands: "Islands",
};

/** Compact summary & applied flag for the Filters trigger in the top-right CommandBar. */
export function filterSummary(
  view: string | null,
  route: Route,
  nodes: GraphNode[],
  meta: Meta | null,
  data: ViewData | null,
): { summary: string | null; applied: boolean } {
  const f = route.filters;
  const hideTests = getBool(f, "hideTests", true);

  if (view === "project-map") {
    const level = route.level ?? (route.focus ? null : "files");
    const levelText = level ? (LEVEL_NAMES[level] ?? level) : "Direct";
    const totalWs = meta?.counts.workspaces ?? nodes.filter((n) => n.kind === "workspace").length;
    const pickedWs = getList(f, "workspaces");
    const shownWs = pickedWs ? pickedWs.length : totalWs;
    const wsPart = totalWs > 0 ? `${shownWs}/${totalWs}` : null;
    const applied =
      hideTests ||
      pickedWs !== null ||
      getList(f, "repos") !== null ||
      getList(f, "kinds") !== null ||
      getBool(f, "exportedOnly", false) ||
      getBool(f, "showExternal", false) ||
      route.level !== null;
    return { summary: wsPart ? `${levelText} · ${wsPart}` : levelText, applied };
  }

  if (view === "map-3d") {
    const style = readStyle(f);
    const styleText = STYLE_NAMES[style] ?? style;
    const level = route.level === "workspaces" || route.level === "files" ? route.level : "dirs";
    const summary = style === "settlements" ? styleText : `${styleText} · ${LEVEL_NAMES[level] ?? level}`;
    return { summary, applied: hideTests || style !== "settlements" || route.level !== null };
  }

  if (view === "ego") {
    const hops = route.hops ?? 1;
    const summary = `${hops} ${hops === 1 ? "hop" : "hops"}`;
    const applied =
      hideTests || hops !== 1 || getList(f, "edgeKinds") !== null || getList(f, "expand") !== null;
    return { summary, applied };
  }

  if (view === "duplicates") {
    const tiers = getList(f, "tiers");
    const ws = getList(f, "workspaces");
    const summary = tiers ? `${tiers.length}/4 tiers` : hideTests ? "No tests" : "All";
    const applied = hideTests || tiers !== null || ws !== null || f.minSize !== undefined;
    return { summary, applied };
  }

  if (view === "review") {
    const rv = data?.review;
    const summary = rv ? (rv.mode === "rings" ? "Rings" : rv.map.toUpperCase()) : null;
    return { summary, applied: rv !== null && rv !== undefined };
  }

  if (view === "slices" || view === "pages") {
    const count = Object.keys(f).filter((k) => k !== "scenario").length;
    const levelText = route.level ? (LEVEL_NAMES[route.level] ?? route.level) : null;
    return {
      summary: levelText ?? (count > 0 ? `${count} active` : null),
      applied: hideTests || count > 0 || route.level !== null,
    };
  }

  const activeKeys = Object.keys(f).filter((k) => k !== "scenario");
  return {
    summary: activeKeys.length > 0 ? `${activeKeys.length} active` : null,
    applied: activeKeys.length > 0,
  };
}

/**
 * The Refresh button (spec section 11 (c)): the explorer refreshes on request only. It switches to the Plum
 * applied state while files are out of date; the "Out of date (n files)" marker sits in the bottom-left bar.
 */
export function RefreshButton() {
  const { stale, running, error, last } = useRefresh();
  const title = running
    ? "Re-indexing the changed files…"
    : stale > 0
      ? `${stale} ${stale === 1 ? "file has" : "files have"} changed since the map was last refreshed. Refresh re-indexes them and keeps the layout.`
      : last
        ? `Up to date. Last refresh: ${last.changed.files} files, ${last.changed.functions} functions, ${last.ms} ms.`
        : "Re-index files changed since the map was built";
  return (
    <GlassButton
      state={stale > 0 ? "applied" : "default"}
      className="refresh-btn"
      onClick={() => void refreshStore.run()}
      disabled={running}
      aria-busy={running}
      title={error ? `${title} Last error: ${error}` : title}
    >
      <HugeiconsIcon
        icon={running ? Loading03Icon : RefreshIcon}
        size={14}
        aria-hidden="true"
        className={running ? "animate-spin motion-reduce:animate-none" : undefined}
      />
      <span>{running ? "Refreshing…" : "Refresh"}</span>
    </GlassButton>
  );
}

/** "Out of date (n files)" while files changed since the last refresh, or why the last refresh failed. */
export function StaleMarker() {
  const { stale, running, error } = useRefresh();
  if (running) return null;
  if (error)
    return (
      <Badge variant="destructive" className="refresh-error h-auto" role="alert">
        <HugeiconsIcon icon={Alert02Icon} size={14} aria-hidden="true" />
        Refresh failed: {error}
      </Badge>
    );
  if (stale <= 0) return null;
  return (
    <Badge
      variant="outline"
      className="stale-marker border-[var(--warn-border)] bg-[var(--warn-bg)] text-[var(--warn-text)]"
      role="status"
      data-testid="stale-marker"
    >
      Out of date ({stale} {stale === 1 ? "file" : "files"})
    </Badge>
  );
}

/**
 * Floating top-right Liquid Glass Command Bar (`40px` height, `20px` radius):
 * recessed Search input (`⌘K`), Refresh button, and Filters sheet toggle with live summary.
 */
export function CommandBar({ nodes, data }: { nodes: GraphNode[]; data: ViewData | null }) {
  const { state, view, toggleFilters } = useStore();
  const { route, meta, filtersOpen } = state;
  const { summary, applied } = filterSummary(view, route, nodes, meta, data);

  return (
    <GlassSurface
      as="header"
      variant="bar"
      className="bar-tr"
      aria-label="Command bar"
      data-testid="command-bar"
    >
      <SearchBox />
      <GlassDivider />
      <RefreshButton />
      <GlassDivider />
      <GlassButton
        state={filtersOpen || applied ? "applied" : "default"}
        className="filters-btn"
        aria-expanded={filtersOpen}
        aria-controls="filters-sheet"
        aria-label={filtersOpen ? "Close filters" : "Filters"}
        data-testid="filters-toggle"
        onClick={toggleFilters}
      >
        <HugeiconsIcon icon={FilterHorizontalIcon} size={14} aria-hidden="true" />
        <span className="filters-btn-label">Filters</span>
        {summary && <span className="filters-btn-summary">{summary}</span>}
        <HugeiconsIcon icon={ArrowDown01Icon} size={13} className="filters-chevron" aria-hidden="true" />
      </GlassButton>
    </GlassSurface>
  );
}
