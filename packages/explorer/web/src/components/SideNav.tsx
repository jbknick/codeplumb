import {
  BrowserIcon,
  Bug01Icon,
  Copy01Icon,
  CubeIcon,
  DashboardSquare01Icon,
  FlowConnectionIcon,
  GitPullRequestIcon,
  Layers01Icon,
  LayoutTable01Icon,
  LayoutTable02Icon,
  Menu02Icon,
  Route01Icon,
  ShuffleIcon,
  SidebarLeftIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { useEffect, useMemo } from "react";
import type { GraphNode, Meta, ViewInfo } from "../api.ts";
import { useConnectionLost } from "../connection.ts";
import { debugEnabled } from "../debug.ts";
import { displayOfId } from "../ids.ts";
import { useStore } from "../store.tsx";
import { GlassButton, GlassDivider, GlassSurface } from "./GlassSurface.tsx";
import { SavedViews } from "./SavedViews.tsx";
import { TabsIndicator, TabsList, TabsRoot, TabsTab } from "./smoothui/tabs/index.tsx";
import { Button } from "./ui/button.tsx";

const VIEW_GROUPS: { label: string; ids: readonly string[] }[] = [
  { label: "Structure", ids: ["project-map", "map-3d", "slices", "pages"] },
  { label: "Inspection", ids: ["ego", "duplicates", "review"] },
  { label: "Data flow", ids: ["endpoints", "page-api", "api-tables", "feature-path", "table-usage"] },
];

const VIEW_ICONS: Record<string, IconSvgElement> = {
  "project-map": DashboardSquare01Icon,
  "map-3d": CubeIcon,
  slices: Menu02Icon,
  pages: BrowserIcon,
  ego: FlowConnectionIcon,
  duplicates: Copy01Icon,
  review: GitPullRequestIcon,
  endpoints: ShuffleIcon,
  "page-api": ShuffleIcon,
  "api-tables": LayoutTable01Icon,
  "feature-path": Route01Icon,
  "table-usage": LayoutTable02Icon,
  debug: Bug01Icon,
};

const SHORTCUTS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"] as const;

export interface GroupedSection {
  label: string;
  items: { view: ViewInfo; shortcut?: string }[];
}

/** Group server views into Structure, Inspection, Data flow, Other, and optional Debug. */
export function groupViews(views: readonly ViewInfo[]): GroupedSection[] {
  const byId = new Map(views.map((v) => [v.id, v]));
  const placed = new Set<string>();
  const raw: { label: string; views: ViewInfo[] }[] = [];

  for (const g of VIEW_GROUPS) {
    const list: ViewInfo[] = [];
    for (const id of g.ids) {
      const hit = byId.get(id);
      if (hit) {
        list.push(hit);
        placed.add(id);
      }
    }
    if (list.length > 0) raw.push({ label: g.label, views: list });
  }

  const other = views.filter((v) => !placed.has(v.id) && v.id !== "debug");
  if (other.length > 0) raw.push({ label: "Other", views: other });

  const debugView = byId.get("debug");
  if (debugView) raw.push({ label: "Debug", views: [debugView] });

  let slot = 0;
  return raw.map((sec) => ({
    label: sec.label,
    items: sec.views.map((v) => {
      const shortcut = slot < SHORTCUTS.length ? SHORTCUTS[slot++] : undefined;
      return shortcut ? { view: v, shortcut } : { view: v };
    }),
  }));
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

/**
 * Floating left Liquid Glass navigation panel (`240px` wide, `24px` radius): brand + repo/SHA + scope,
 * vertical grouped SmoothUI view tabs with 1-9/0 shortcuts, inline Saved views footer, and Index totals.
 * Collapses into a compact `40px` top-left glass bar showing CodePlumb and the active view title.
 */
export function SideNav({ nodes }: { nodes: GraphNode[] }) {
  const { state, view, setView, navigate, toggleSideNav } = useStore();
  const { meta, route, sideNavOpen } = state;
  const connectionLost = useConnectionLost();

  const visibleViews = useMemo(
    () => (meta?.views ?? []).filter((v) => v.id !== "debug" || v.id === view || debugEnabled()),
    [meta?.views, view],
  );
  const sections = useMemo(() => groupViews(visibleViews), [visibleViews]);
  const flatItems = useMemo(() => sections.flatMap((s) => s.items), [sections]);

  // Global keyboard shortcuts: 1-9, 0 switch to enabled views in display order.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isEditable(e.target)) return;
      const idx = SHORTCUTS.indexOf(e.key as (typeof SHORTCUTS)[number]);
      if (idx === -1) return;
      const entry = flatItems[idx];
      if (!entry?.view.enabled) return;
      e.preventDefault();
      if (entry.view.id !== view) setView(entry.view.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flatItems, view, setView]);

  const activeInfo = visibleViews.find((v) => v.id === view);
  const activeIcon = (view && VIEW_ICONS[view]) || Layers01Icon;

  // Compact 40px top-left glass bar when collapsed.
  if (!sideNavOpen) {
    return (
      <GlassSurface as="nav" variant="bar" className="bar-tl" aria-label="Views" data-testid="side-nav-bar">
        <GlassButton
          iconOnly
          onClick={toggleSideNav}
          aria-expanded={false}
          aria-label="Expand sidebar"
          title="Expand sidebar"
        >
          <HugeiconsIcon icon={SidebarLeftIcon} size={15} aria-hidden="true" />
        </GlassButton>
        <span className="bar-tl-brand">
          <span className="brand-dot" aria-hidden="true" />
          <span className="brand">CodePlumb</span>
        </span>
        {activeInfo && (
          <>
            <GlassDivider />
            <span className="bar-tl-view" title={activeInfo.title}>
              <HugeiconsIcon icon={activeIcon} size={14} aria-hidden="true" />
              <span>{activeInfo.title}</span>
            </span>
          </>
        )}
      </GlassSurface>
    );
  }

  const focusLabel = route.focus
    ? (nodes.find((n) => n.id === route.focus)?.shortLabel ??
      nodes.find((n) => n.id === route.focus)?.label ??
      displayOfId(route.focus))
    : null;
  const c: Partial<Meta["counts"]> = meta?.counts ?? {};

  const canResetScope = route.focus !== null && view === "project-map";
  const repoCount = meta?.repos?.length ?? 0;

  return (
    <GlassSurface as="nav" variant="panel" className="side-nav" aria-label="Views" data-testid="side-nav">
      <div className="side-nav-head">
        <div className="side-nav-brand-row">
          <span className="brand-mark">
            <span className="brand-dot" aria-hidden="true" />
            <span className="brand">CodePlumb</span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="nav-collapse-btn"
            onClick={toggleSideNav}
            aria-expanded={true}
            aria-label="Collapse sidebar"
            title="Collapse sidebar"
          >
            <HugeiconsIcon icon={SidebarLeftIcon} size={14} aria-hidden="true" />
          </Button>
        </div>

        {meta && (
          <div className="side-nav-meta" title={meta.headSha ? `${meta.repo} at ${meta.headSha}` : meta.repo}>
            <span className="repo-name">{meta.repo}</span>
            {meta.headSha && <code className="sha">{meta.headSha.slice(0, 7)}</code>}
          </div>
        )}

        <div className="side-nav-scope">
          <span className="scope-label">Scope</span>
          {canResetScope && focusLabel ? (
            <button
              type="button"
              className="scope-reset"
              title={`${focusLabel} — click to show whole repo`}
              onClick={() => navigate({ focus: null, level: null })}
            >
              {focusLabel}
            </button>
          ) : (
            <span className="scope-value" title={focusLabel ?? "Whole repo"}>
              {focusLabel ?? (repoCount > 1 ? `All repos (${repoCount})` : "Whole repo")}
            </span>
          )}
        </div>
      </div>

      <div className="side-nav-rule" aria-hidden="true" />

      <div className="side-nav-scroll">
        <TabsRoot
          orientation="vertical"
          value={view ?? ""}
          onValueChange={(id) => {
            const picked = visibleViews.find((v) => v.id === id);
            if (picked?.enabled) setView(picked.id);
          }}
        >
          <TabsList variant="pill" aria-label="Views" className="nav-tabs-list">
            {sections.map((section) => (
              <div className="nav-group" key={section.label}>
                <div className="nav-group-label" role="presentation">
                  {section.label}
                </div>
                {section.items.map(({ view: v, shortcut }) => {
                  const icon = VIEW_ICONS[v.id] ?? Layers01Icon;
                  return (
                    <TabsTab
                      key={v.id}
                      value={v.id}
                      className="nav-tab"
                      aria-disabled={!v.enabled}
                      aria-keyshortcuts={v.enabled ? shortcut : undefined}
                      title={v.enabled ? undefined : (v.reason ?? `${v.title} is not available yet`)}
                    >
                      <HugeiconsIcon icon={icon} size={15} className="nav-tab-icon" aria-hidden="true" />
                      <span className="nav-tab-title">{v.title}</span>
                      {shortcut && <span className="nav-kbd" aria-hidden="true" data-key={shortcut} />}
                    </TabsTab>
                  );
                })}
              </div>
            ))}
            <TabsIndicator className="nav-tab-indicator" />
          </TabsList>
        </TabsRoot>
      </div>

      <div className="side-nav-rule" aria-hidden="true" />

      <SavedViews />

      <div className="side-nav-rule" aria-hidden="true" />

      <section
        className="side-nav-index"
        aria-label="Index totals"
        data-testid="index-totals"
        data-current={connectionLost ? "false" : "true"}
        style={connectionLost ? { opacity: 0.6 } : undefined}
      >
        <div className="side-nav-index-title">{connectionLost ? "Index (not current)" : "Index"}</div>
        {(c.workspaces !== undefined || c.files !== undefined) && (
          <div className="side-nav-index-line">
            {c.workspaces !== undefined && <span>{c.workspaces.toLocaleString("en-US")} workspaces</span>}
            {c.workspaces !== undefined && c.files !== undefined && (
              <span className="idx-dot" aria-hidden="true">
                ·
              </span>
            )}
            {c.files !== undefined && <span>{c.files.toLocaleString("en-US")} files</span>}
          </div>
        )}
        {(c.symbols !== undefined || c.edges !== undefined) && (
          <div className="side-nav-index-line">
            {c.symbols !== undefined && <span>{c.symbols.toLocaleString("en-US")} symbols</span>}
            {c.symbols !== undefined && c.edges !== undefined && (
              <span className="idx-dot" aria-hidden="true">
                ·
              </span>
            )}
            {c.edges !== undefined && <span>{c.edges.toLocaleString("en-US")} edges</span>}
          </div>
        )}
        {c.backlog !== undefined && (
          <div className="side-nav-index-line">
            <span>Backlog: {c.backlog}</span>
          </div>
        )}
        {c.workingFiles !== undefined && (
          <div className="side-nav-index-line">
            <span>Working changes: {c.workingFiles} files</span>
          </div>
        )}
      </section>
    </GlassSurface>
  );
}
