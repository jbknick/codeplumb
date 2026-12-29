import { Loading03Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api } from "./api.ts";
import { CanvasControlsProvider } from "./canvasControls.tsx";
import { CameraBar } from "./components/CameraBar.tsx";
import { CommandBar } from "./components/CommandBar.tsx";
import { FilterSheet } from "./components/FilterSheet.tsx";
import { Inspector } from "./components/Inspector.tsx";
import { SideNav } from "./components/SideNav.tsx";
import { TeamViewBar } from "./components/TeamViewBar.tsx";
import { Button } from "./components/ui/button.tsx";
import { ViewErrorBoundary } from "./components/ViewErrorBoundary.tsx";
import { ViewportBar } from "./components/ViewportBar.tsx";
import { CONNECTION_LOST } from "./connection.ts";
import { useViewData } from "./hooks.ts";
import { useRefresh } from "./refresh.ts";
import { focusPromptOnError, getCanvas, getFocusPrompt } from "./slots.ts";
import { useStore } from "./store.tsx";
import { drillPatch } from "./views/drill.ts";
import "./canvases.ts";
import "./views/index.ts";
import { inspectorHidden, viewFilters } from "./views/planModel.ts";

/** Rows one side of the ego view may have, from the room the canvas leaves (see canvas/bowtieLayout.ts): about 30px a row. */
export function egoMaxRows(innerHeight: number): number {
  const canvasHeight = innerHeight - 40 - 40; // floating 40px corner bars
  return Math.max(8, Math.min(24, Math.floor((canvasHeight - 96) / 30)));
}

function useEgoMaxRows(): number {
  const [h, setH] = useState(() => (typeof window === "undefined" ? 900 : window.innerHeight));
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const onResize = () => {
      clearTimeout(t);
      t = setTimeout(() => setH(window.innerHeight), 300);
    };
    window.addEventListener("resize", onResize);
    return () => {
      clearTimeout(t);
      window.removeEventListener("resize", onResize);
    };
  }, []);
  return egoMaxRows(h);
}

function isInputFocused(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

export function App() {
  const store = useStore();
  const { state, view, navigate, selectNode, setFiltersOpen, setHover, setView } = store;
  const { route, meta, metaError, sideNavOpen, filtersOpen } = state;
  const FocusPrompt = view ? getFocusPrompt(view) : null;
  const needsFocus = FocusPrompt !== null && !route.focus;
  const maxRows = useEgoMaxRows();
  const filters = useMemo(
    () => (view === "ego" ? { ...route.filters, maxRows: String(maxRows) } : viewFilters(route.filters)),
    [view, route.filters, maxRows],
  );
  const { data, loading, error } = useViewData(needsFocus ? null : view, {
    focus: route.focus,
    level: route.level,
    hops: route.hops,
    saved: route.saved,
    filters,
  });

  const nodes = needsFocus ? [] : (data?.nodes ?? []);
  const edges = needsFocus ? [] : (data?.edges ?? []);
  const Canvas = getCanvas(data?.layoutHint ?? "list");

  // After a refresh the selection stays, unless its node is gone from the index.
  const { generation } = useRefresh();
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a refresh (a new generation) re-checks the selection
  useEffect(() => {
    const sel = route.sel;
    if (generation === 0 || !sel) return;
    const controller = new AbortController();
    api.node(sel, controller.signal).catch((err: unknown) => {
      if (!controller.signal.aborted && err instanceof ApiError && err.status === 404) selectNode(null);
    });
    return () => controller.abort();
  }, [generation]);

  // Escape closes the Inspector first, else the Filters sheet (unless an input/select has focus).
  // Kept in a ref so the window listener stays stably registered across selection/filter toggles and is never
  // removed mid-dispatch when a canvas Escape handler triggers a synchronous React flush.
  const escapeRef = useRef({ sel: route.sel, filtersOpen, selectNode, setFiltersOpen });
  escapeRef.current = { sel: route.sel, filtersOpen, selectNode, setFiltersOpen };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isInputFocused(e.target)) return;
      const cur = escapeRef.current;
      if (cur.sel && !inspectorHidden()) {
        e.preventDefault();
        cur.selectNode(null);
      } else if (cur.filtersOpen) {
        e.preventDefault();
        cur.setFiltersOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (metaError) {
    return (
      <div className="fatal glass glass--panel" role="alert">
        <h1>Cannot reach the CodePlumb server</h1>
        <p>{metaError}. Start it again with `codeplumb map`, or open the link from `codeplumb_open_view`.</p>
      </div>
    );
  }

  const onDrill = (id: string) => {
    const node = nodes.find((n) => n.id === id);
    const patch = view && node ? drillPatch(view, node) : null;
    if (patch) navigate(patch);
    else selectNode(id);
  };

  // A store with no file in it: the repository was never indexed (or its index was cleared). Said in words, with the fix.
  const notIndexed = meta !== null && meta.counts.files === 0 && meta.counts.symbols === 0;
  let center: ReactNode;
  let padded = false;
  if (error === CONNECTION_LOST) {
    center = (
      <div className="empty-state" role="alert" data-testid="connection-lost">
        <h2>The explorer is no longer running</h2>
        <p>
          Start it again with <code>codeplumb map</code>, then reload this page. What is shown may be out of
          date.
        </p>
      </div>
    );
    padded = true;
  } else if (notIndexed) {
    center = (
      <div className="empty-state" role="status" data-testid="not-indexed">
        <h2>This repository has no index yet</h2>
        <p>
          Run <code>codeplumb init</code> in the repository, then reload this page.
        </p>
      </div>
    );
    padded = true;
  } else if (needsFocus && FocusPrompt && view) {
    center = <FocusPrompt viewId={view} />;
    padded = true;
  } else if (error && FocusPrompt && view && route.focus && focusPromptOnError(view)) {
    center = <FocusPrompt viewId={view} notice={`Cannot show ${route.focus}: ${error}`} />;
    padded = true;
  } else if (error) {
    center = (
      <div className="empty-state" role="alert">
        <h2>This view could not be loaded</h2>
        <p>{error}</p>
        {view && (
          <Button variant="outline" onClick={() => setView(view)}>
            <HugeiconsIcon icon={RefreshIcon} size={14} aria-hidden="true" />
            Reset this view
          </Button>
        )}
      </div>
    );
    padded = true;
  } else if (!data) {
    center = (
      <p className="empty inline-flex items-center gap-2 p-4 text-muted-foreground">
        <HugeiconsIcon
          icon={Loading03Icon}
          size={16}
          aria-hidden="true"
          className="animate-spin motion-reduce:animate-none"
        />
        Loading view…
      </p>
    );
    padded = true;
  } else {
    padded =
      data.layoutHint === "clusters" ||
      data.layoutHint === "list" ||
      (data.layoutHint === "review" && !data.review);
    center = (
      <Canvas
        nodes={nodes}
        edges={edges}
        layoutHint={data.layoutHint}
        data={data}
        focus={route.sel}
        onSelect={(id) => selectNode(id)}
        onHover={setHover}
        onDrill={onDrill}
      />
    );
  }

  const appClasses = [
    "app",
    route.sel ? "has-inspector" : "",
    sideNavOpen ? "" : "nav-collapsed",
    filtersOpen ? "filters-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <CanvasControlsProvider>
      <div className={appClasses}>
        <main className={padded ? "center center--padded" : "center"}>
          <ViewErrorBoundary
            resetKeys={[
              JSON.stringify([view, route.focus, route.level, route.hops, route.saved, route.filters]),
              data,
              error,
            ]}
          >
            {center}
          </ViewErrorBoundary>
        </main>
        <SideNav nodes={nodes} />
        <TeamViewBar />
        <CommandBar nodes={nodes} data={needsFocus ? null : data} />
        <FilterSheet
          open={filtersOpen}
          onClose={() => setFiltersOpen(false)}
          viewId={view}
          nodes={nodes}
          edges={edges}
          data={needsFocus ? null : data}
          filters={route.filters}
          onFiltersChange={(f) => navigate({ filters: f })}
          route={route}
          onRouteChange={navigate}
        />
        {route.sel && <Inspector nodes={nodes} review={needsFocus ? null : (data?.review ?? null)} />}
        <ViewportBar
          shownNodes={nodes.length}
          shownEdges={edges.length}
          loading={loading && !needsFocus}
          error={needsFocus ? null : error}
        />
        <CameraBar />
      </div>
    </CanvasControlsProvider>
  );
}
