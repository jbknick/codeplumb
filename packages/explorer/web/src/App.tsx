import { Loading03Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { ApiError, api } from "./api.ts";
import { Inspector } from "./components/Inspector.tsx";
import { LeftPanel } from "./components/LeftPanel.tsx";
import { StatusBar } from "./components/StatusBar.tsx";
import { TeamViewBar } from "./components/TeamViewBar.tsx";
import { TopBar } from "./components/TopBar.tsx";
import { Button } from "./components/ui/button.tsx";
import { ViewErrorBoundary } from "./components/ViewErrorBoundary.tsx";
import { useViewData } from "./hooks.ts";
import { useRefresh } from "./refresh.ts";
import { focusPromptOnError, getCanvas, getFocusPrompt } from "./slots.ts";
import { useStore } from "./store.tsx";
import { drillPatch } from "./views/drill.ts";
import "./canvases.ts";
import "./views/index.ts";

/** Rows one side of the ego view may have, from the room the canvas leaves (see canvas/bowtieLayout.ts): about 30px a row. */
export function egoMaxRows(innerHeight: number): number {
  const canvasHeight = innerHeight - 56 - 32; // top bar and status bar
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

export function App() {
  const store = useStore();
  const { state, view, navigate, selectNode, toggleLeft, setHover, setView } = store;
  const { route, meta, metaError, leftOpen } = state;
  const FocusPrompt = view ? getFocusPrompt(view) : null;
  const needsFocus = FocusPrompt !== null && !route.focus;
  const maxRows = useEgoMaxRows();
  const filters = useMemo(
    () => (view === "ego" ? { ...route.filters, maxRows: String(maxRows) } : route.filters),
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && route.sel && !(e.target instanceof HTMLInputElement)) selectNode(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [route.sel, selectNode]);

  if (metaError) {
    return (
      <div className="fatal" role="alert">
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

  let center: ReactNode;
  if (needsFocus && FocusPrompt && view) center = <FocusPrompt viewId={view} />;
  else if (error && FocusPrompt && view && route.focus && focusPromptOnError(view))
    center = <FocusPrompt viewId={view} notice={`Cannot show ${route.focus}: ${error}`} />;
  else if (error)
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
  else if (!data)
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
  else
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

  return (
    <div className={`app ${route.sel ? "has-inspector" : ""} ${leftOpen ? "" : "left-collapsed"}`}>
      <TopBar />
      <LeftPanel
        open={leftOpen}
        onToggle={toggleLeft}
        viewId={view}
        nodes={nodes}
        edges={edges}
        data={needsFocus ? null : data}
        filters={route.filters}
        onFiltersChange={(filters) => navigate({ filters })}
        route={route}
        onRouteChange={navigate}
      />
      <main className="center">
        <TeamViewBar />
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
      {route.sel && <Inspector nodes={nodes} review={needsFocus ? null : (data?.review ?? null)} />}
      <StatusBar
        meta={meta}
        shownNodes={nodes.length}
        shownEdges={edges.length}
        loading={loading && !needsFocus}
        error={needsFocus ? null : error}
      />
    </div>
  );
}
