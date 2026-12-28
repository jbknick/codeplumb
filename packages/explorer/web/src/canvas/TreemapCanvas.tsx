import { displayOfId } from "../ids.ts";
import "./canvas.css";
import { AnimatePresence } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Filters, type GraphNode } from "../api.ts";
import { badgeTipLines } from "../badges.ts";
import { useRegisterCamera } from "../canvasControls.tsx";
import { GlassSurface } from "../components/GlassSurface.tsx";
import Breadcrumb from "../components/smoothui/breadcrumb/index.tsx";
import { debugEnabled } from "../debug.ts";
import type { HealthModel } from "../health.ts";
import { useHealthModel } from "../healthStore.ts";
import { useRankView } from "../rankedFiles/store.ts";
import { useRanked } from "../rankedFiles/useRanked.ts";
import { useRefresh } from "../refresh.ts";
import type { CanvasProps } from "../slots.ts";
import { useStore } from "../store.tsx";
import { currentScheme } from "../theme.ts";
import { usePlanLayer } from "../views/estimateStore.ts";
import { getBool } from "../views/filterUtils.ts";
import { HealthOverlay } from "../views/HealthOverlay.tsx";
import { PlanLayerToggle } from "../views/PlanLayerToggle.tsx";
import { PlanPanel } from "../views/PlanPanel.tsx";
import { initialColours, personColour } from "../views/personColours.ts";
import { inspectorHidden, planTiles, viewFilters } from "../views/planModel.ts";
import { useReviewFocus } from "../views/reviewFocus.ts";
import {
  focusedChange,
  layerFocus,
  MARK_COLOURS,
  paintLayer,
  reviewTipLines,
  showOf,
} from "../views/reviewModel.ts";
import { TeamLayerPanel } from "../views/TeamLayerPanel.tsx";
import { TeamLayerToggle } from "../views/TeamLayerToggle.tsx";
import { areaMarkers, collisionPins, teamReach, teamReviewLayer, visibleSets } from "../views/teamModel.ts";
import { useTeam } from "../views/teamStore.ts";
import { type CollisionPinsEnv, useCollisionPins } from "./collisionPins.ts";
import { GROUP_KIND, kindTier, type TreeNode } from "./hierarchy.ts";
import { Legend } from "./Legend.tsx";
import { runLayout } from "./layoutClient.ts";
import { MapKeyBody } from "./MapKey.tsx";
import {
  type Camera,
  type CellLink,
  type CollisionPinMark,
  type DrawEnv,
  type DrawResult,
  distanceToPolyline,
  drawMap,
  type EdgeHit,
  locatePath,
  pickCell,
  type ReviewPaintEnv,
  type TeamAreaMarker,
} from "./mapDraw.ts";
import { type FitPad, fitCamera, fitGroupCamera, rootRect, screenRectOf, worldRectOf } from "./mapGeom.ts";
import { DEFAULT_VIEWPORT, FIT_INSETS, keepFrom } from "./mapLayout.ts";
import { mapView, useMapView } from "./mapView.ts";
import { type PlanMemory, type PlanPaint, planPaint } from "./planPaint.ts";
import { hashPositions } from "./prng.ts";
import {
  brightSet,
  buildScene,
  folderTitle,
  layoutInputFor,
  nodeTitle,
  type Scene,
  selectionLinks,
} from "./scene.ts";
import { type CanvasTheme, readTheme } from "./style.ts";
import type { KeepLayout, LayoutResult, MapGeometry, Rect } from "./types.ts";
import { type Level, levelForRatio } from "./zoom.ts";

export interface TreemapCanvasProps extends CanvasProps {
  scene: Scene;
  /** True when the shell shows a legend of its own for this view, so no floating one is drawn. */
  panelLegend: boolean;
}

interface Tooltip {
  x: number;
  y: number;
  title: string;
  lines: string[];
}

const MAX_SCALE = 90;
/** Team markers fade in and out over this long, and each one starts this much after the one before. */
const TEAM_FADE_MS = 150;
const TEAM_STAGGER_MS = 20;
/** The camera counts as zoomed in past this multiple of the fit zoom (the breadcrumb shows). */
const ZOOMED_PAST_FIT = 1.12;
/** Folder strips stick this far from the top while the breadcrumb is shown (it sits below the List/Graph toggle). */
const STICKY_BELOW_CRUMB = 74;

interface Crumb {
  index: number;
  label: string;
}

function plain(id: string): string {
  return displayOfId(id);
}

/** The last finished layout of a canvas, so a refresh can keep it (spec section 11 (c)). */
interface LastLayout {
  /** View, focus, level, filters and hint: a refresh keeps the layout only for the same picture. */
  routeKey: string;
  generation: number;
  /** This layout itself kept an earlier one: later layouts of the same picture keep it too. */
  kept: boolean;
  ids: string[];
  roots: boolean[];
  map: MapGeometry;
  /** The camera when the canvas was last drawn, and whether the user had moved it. */
  cam: Camera | null;
  userMoved: boolean;
}

/** File nodes fetched in the background for the Folders-level mosaic, by request (focus + filters). */
const mosaicCache = new Map<string, GraphNode[]>();

/**
 * Folders level: the response has no files, so ask once for the Files level and keep its file nodes, which fill
 * the folders with a faint mosaic. Returns null until they are there (or when the request fails).
 */
function useMosaicFiles(
  active: boolean,
  view: string | null,
  focus: string | null,
  filters: Filters,
  generation: number,
): GraphNode[] | null {
  const key = JSON.stringify([view, focus, filters, generation]);
  const [loaded, setLoaded] = useState<{ key: string; files: GraphNode[] } | null>(() => {
    const hit = mosaicCache.get(key);
    return hit ? { key, files: hit } : null;
  });
  useEffect(() => {
    if (!active || !view) return;
    const hit = mosaicCache.get(key);
    if (hit) {
      setLoaded({ key, files: hit });
      return;
    }
    const controller = new AbortController();
    api.view(view, { focus: focus ?? undefined, level: "files", filters }, controller.signal).then(
      (data) => {
        const files = data.nodes.filter((n) => n.kind === "file");
        mosaicCache.set(key, files);
        setLoaded({ key, files });
      },
      () => {}, // the mosaic is decoration: without it the folders stay plain
    );
    return () => controller.abort();
  }, [active, view, focus, filters, key]);
  return active && loaded?.key === key ? loaded.files : null;
}

/** The hierarchical map: workspace boxes in a layered diagram, a treemap inside each, drawn on one canvas. */
export function TreemapCanvas({
  scene: baseScene,
  nodes,
  edges,
  layoutHint,
  focus,
  onSelect,
  onHover,
  onDrill,
  panelLegend,
  data,
}: TreemapCanvasProps) {
  const { view, state } = useStore();
  const { route } = state;
  const { generation, fresh } = useRefresh();
  // Folders level: file cells arrive in the background and are drawn as a faint mosaic (see `useMosaicFiles`).
  const wantMosaic =
    route.level === "dirs" && layoutHint === "nested-elk" && !baseScene.nodes.some((n) => n.kind === "file");
  const filters = useMemo(() => viewFilters(route.filters), [route.filters]);
  const mosaicFiles = useMosaicFiles(wantMosaic, view, route.focus, filters, generation);
  const scene = useMemo(() => {
    if (!mosaicFiles || mosaicFiles.length === 0) return baseScene;
    const known = new Set(baseScene.nodes.map((n) => n.id));
    const files = mosaicFiles.filter((f) => f.parent && known.has(f.parent) && !known.has(f.id));
    return files.length === 0
      ? baseScene
      : buildScene([...baseScene.nodes, ...files], edges, layoutHint, {
          mosaic: true,
          repos: baseScene.repos,
          repoLevel: baseScene.repoLevel,
          ...(baseScene.sticky ? { sticky: baseScene.sticky } : {}),
        });
  }, [baseScene, mosaicFiles, edges, layoutHint]);
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [theme, setTheme] = useState<CanvasTheme>(() => readTheme(null));
  const [layout, setLayout] = useState<(LayoutResult & { key: string; kept?: boolean }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [level, setLevel] = useState<Level>("far");
  const [tooltip, setTooltip] = useState<Tooltip | null>(null);
  const [tick, setTick] = useState(0);
  const [crumbs, setCrumbs] = useState<Crumb[] | null>(null);
  const [zoomedIn, setZoomedIn] = useState(false);
  const layoutViewport = useRef<{ w: number; h: number } | null>(null);
  const lastLayout = useRef<LastLayout | null>(null);
  /** Set by the Re-layout button: the next layout starts from scratch instead of keeping the last one. */
  const fromScratch = useRef(false);
  /** A re-layout asked for only because the canvas changed size is dropped once the reader has the camera. */
  const forSize = useRef(false);
  const holdsCamera = useRef<() => boolean>(() => false);
  const shownKey = useRef<string | null>(null);
  const routeKey = JSON.stringify([view, route.focus, route.level, filters, layoutHint]);
  const ui = useMapView();
  // Team layer: on the project map only, and only while the cache says it is available and the switch is on.
  const team = useTeam();
  const teamOn = view === "project-map" && !data?.review && team.data?.available === true && team.on;
  const teamSets = useMemo(
    () => (teamOn ? visibleSets(team.data, team.people, team.show) : []),
    [teamOn, team.data, team.people, team.show],
  );
  const teamPicked = teamSets.find((c) => c.id === team.pickedId) ?? null;
  // Plan layer: the same place, with the estimate the link names.
  const planLayer = usePlanLayer();
  const planOn = view === "project-map" && !data?.review && planLayer.list !== null && planLayer.on;
  const planDetail =
    planOn && planLayer.detail?.estimate.plan_id === route.filters.plan ? planLayer.detail : null;
  // Files level: the largest files get numbered markers on their tiles (the same ranking as the left panel's list).
  const filesLevel = route.level === "files" || (route.level === null && !route.focus);
  const ranked = useRanked(
    nodes,
    getBool(route.filters, "hideTests", true),
    filesLevel && !baseScene.mosaic && !data?.review && !teamOn && !planDetail,
  );
  const debug = useMemo(debugEnabled, []);
  const sideNavOpenRef = useRef(state.sideNavOpen);
  sideNavOpenRef.current = state.sideNavOpen;
  const callbacks = useRef({ onSelect, onHover, onDrill });
  callbacks.current = { onSelect, onHover, onDrill };
  const internalSelect = useRef(false);
  const engine = useRef<{
    fit(animate?: boolean): void;
    zoom(factor: number): void;
    zoomTo(index: number): void;
    zoomToGroup(indices: number[]): void;
    redraw(): void;
  } | null>(null);
  const live = useRef({
    theme,
    selected: null as number | null,
    hovered: null as number | null,
    highlightWs: null as number | null,
    panelHover: null as number | null,
    showDeclared: false,
    bright: null as Set<number> | null,
    links: [] as CellLink[],
    hoverEdge: null as string | null,
    ranks: [] as { index: number; rank: number }[],
    rankHover: null as number | null,
    fresh: [] as number[],
    review: null as ReviewPaintEnv | null,
    team: null as { markers: TeamAreaMarker[]; progress(index: number): number } | null,
    pins: null as CollisionPinsEnv | null,
    plan: null as PlanPaint | null,
    health: null as HealthPaint | null,
  });
  /** "Color by" badges by node id, placed on their boxes after every frame. */
  const healthBadges = useRef(new Map<string, HTMLElement>());
  const registerBadge = useCallback((id: string, el: HTMLElement | null) => {
    if (el) healthBadges.current.set(id, el);
    else healthBadges.current.delete(id);
  }, []);

  const sceneKey = useMemo(
    () =>
      `${generation}:${scene.nodes.length}:${scene.edges.length}:${scene.nodes[0]?.id ?? ""}:${scene.nodes.at(-1)?.id ?? ""}`,
    [scene, generation],
  );

  // Theme: follow the shell's CSS variables and the OS color scheme.
  useEffect(() => {
    const update = () => setTheme(readTheme(wrapRef.current));
    update();
    const mq =
      typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    mq?.addEventListener("change", update);
    return () => mq?.removeEventListener("change", update);
  }, []);

  // Layout in a worker. Deterministic, so nothing is saved: positions follow from the data.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` re-runs the layout (Re-layout button)
  useEffect(() => {
    let alive = true;
    setError(null);
    let cancel = () => {};
    let frames = 0;
    // The layout is made for the canvas's real size, so wait (a few frames at most) until it has one.
    const start = () => {
      if (!alive) return;
      const box = boxRef.current;
      const sized = box && box.clientWidth > 0 && box.clientHeight > 0;
      if (!sized && frames++ < 30) {
        requestAnimationFrame(start);
        return;
      }
      const insetW = sideNavOpenRef.current ? 280 : 32;
      const viewport = sized
        ? { w: Math.max(400, box.clientWidth - insetW), h: Math.max(300, box.clientHeight - 88) }
        : DEFAULT_VIEWPORT;
      layoutViewport.current = viewport;
      // After a refresh, the same picture keeps its layout: boxes and the weights of every node that was there.
      const last = lastLayout.current;
      const keepIt =
        !fromScratch.current &&
        last !== null &&
        last.routeKey === routeKey &&
        (last.generation < generation || last.kept);
      fromScratch.current = false;
      const resized = forSize.current;
      forSize.current = false;
      const keep: KeepLayout | undefined =
        keepIt && last ? keepFrom(last.ids, last.map, (i) => last.roots[i] === true) : undefined;
      const job = runLayout({ ...layoutInputFor(scene, layoutHint, null, undefined, viewport), keep });
      cancel = job.cancel;
      job.promise.then(
        (result) => {
          if (!alive) return;
          // Zoomed, dragged or pressed while it was being made: showing it would move what is under the pointer.
          if (resized && shownKey.current === sceneKey && holdsCamera.current()) return;
          shownKey.current = sceneKey;
          if (result.map) {
            lastLayout.current = {
              routeKey,
              generation,
              kept: keepIt,
              ids: scene.nodes.map((n) => n.id),
              roots: scene.tree.nodes.map((n) => n.parent === -1),
              map: result.map,
              cam: keepIt ? (last?.cam ?? null) : null,
              userMoved: keepIt ? (last?.userMoved ?? false) : false,
            };
          }
          setLayout({ ...result, key: sceneKey, kept: keepIt });
        },
        (err: unknown) => {
          if (alive) setError(err instanceof Error ? err.message : String(err));
        },
      );
    };
    start();
    return () => {
      alive = false;
      cancel();
    };
  }, [scene, sceneKey, layoutHint, tick]);

  // Cells the last refresh added or changed (leaves only: the functions, or the files at the Files level).
  const freshIndex = useMemo(() => {
    const out: number[] = [];
    if (fresh.size === 0) return out;
    scene.tree.nodes.forEach((n, i) => {
      if (n.children.length === 0 && fresh.has(n.id)) out.push(i);
    });
    return out;
  }, [scene, fresh]);

  // Review layer (#167): the review drawn over this very map; the layout above never sees it, so nothing moves.
  const teamLayer = useMemo(
    () => (teamPicked ? teamReviewLayer(teamPicked, (id) => scene.tree.index.has(id)) : null),
    [teamPicked, scene],
  );
  const layer = data?.review?.layer ?? teamLayer;
  const show = showOf(route.filters);
  // A selected change (or one of its consumers, picked from the panel) shows only that change's consumers and lines.
  const storedChange = useReviewFocus();
  const focusChange = focusedChange(data?.review, focus, storedChange);
  const reviewFocusOn = useMemo(() => layerFocus(data?.review, focusChange), [data?.review, focusChange]);
  // The dashed outline's fade starts when a session is picked (its id), not when the paint is worked out again.
  const pickedSessionId = teamPicked?.kind === "session" ? teamPicked.id : null;
  const dashed = useMemo(() => (pickedSessionId === null ? null : dashFade()), [pickedSessionId]);
  const reviewPaint = useMemo<ReviewPaintEnv | null>(() => {
    if (!layer) return null;
    const tree = { ids: scene.tree.nodes.map((n) => n.id), parents: scene.tree.nodes.map((n) => n.parent) };
    const paint = paintLayer(tree, layer, show, reviewFocusOn);
    // The Team layer also draws the reachable tier (dashed outlines, "through hub <name>"), which a review layer has not.
    const reach = teamPicked && !data?.review ? teamReach(teamPicked, tree, paint) : null;
    return {
      ...paint,
      colours: MARK_COLOURS[theme.scheme ?? currentScheme()],
      ...(reach ? { reach: reach.reach, hubLabel: reach.hubLabel } : {}),
      // A picked agent session: its changed tiles are outlined with dashes, fading in over 150 ms from now.
      ...(dashed && !data?.review ? { dashed } : {}),
    };
  }, [scene, layer, show, theme.scheme, reviewFocusOn, teamPicked, data?.review, dashed]);

  // Selection and highlight state shared with the draw loop. A changed symbol picked in the review panel selects the
  // cell that shows it at this level (its file, folder or workspace).
  const selectedIndex = focus
    ? (scene.tree.index.get(focus) ?? reviewPaint?.placed.get(focus) ?? null)
    : null;
  // Review (#171): a selected change zooms to its node plus its direct consumers' nodes (not the ones that contain
  // the change's node). The key re-fits when another change in the same node is picked.
  const fitKey = useMemo(() => {
    if (selectedIndex === null || !reviewFocusOn || !focus || focus !== focusChange) return "";
    const nodes = scene.tree.nodes;
    const contains = (a: number, b: number): boolean => {
      for (let k = nodes[b]?.parent ?? -1; k !== -1; k = nodes[k]?.parent ?? -1) if (k === a) return true;
      return false;
    };
    const set = new Set<number>();
    for (const id of reviewFocusOn.direct) {
      const i = scene.tree.index.get(id);
      if (i !== undefined && i !== selectedIndex && !contains(i, selectedIndex)) set.add(i);
    }
    return [...set].sort((a, b) => a - b).join(",");
  }, [scene, reviewFocusOn, focus, focusChange, selectedIndex]);
  const hoverWsIndex = ui.hoverWorkspace ? (scene.tree.index.get(ui.hoverWorkspace) ?? null) : null;
  const rankIndex = useMemo(
    () =>
      ranked.files.flatMap((f) => {
        const index = scene.tree.index.get(f.id);
        return index === undefined ? [] : [{ index, rank: f.rank }];
      }),
    [ranked.files, scene],
  );
  const rankHoverIndex = ranked.hoverFile ? (scene.tree.index.get(ranked.hoverFile) ?? null) : null;
  // Team markers, by tree index, with the owners' own colors. They are hidden while a change set is picked (its
  // colors are on the map then). Each fades and scales in over 150 ms, 20 ms after the one before it, and fades out
  // over 150 ms when a filter removes it; with reduced motion they come and go at once.
  const teamPeople = team.data?.people;
  const markerScheme = theme.scheme ?? currentScheme();
  const teamWanted = useMemo<TeamAreaMarker[]>(
    () =>
      teamPicked
        ? []
        : areaMarkers(teamSets).flatMap((m) => {
            const index = scene.tree.index.get(m.id);
            if (index === undefined) return [];
            const chips = m.owners.map((o) =>
              initialColours(personColour(teamPeople ?? [], o, markerScheme), markerScheme),
            );
            return [{ index, count: m.count, owners: m.owners, chips }];
          }),
    [teamSets, teamPicked, scene, teamPeople, markerScheme],
  );
  const teamAppear = useRef(new Map<number, number>());
  const teamShown = useRef(new Map<number, TeamAreaMarker>());
  const teamLeaving = useRef(new Map<number, { marker: TeamAreaMarker; at: number }>());
  const teamEnv = useMemo(() => {
    if (!teamOn) {
      teamAppear.current.clear();
      teamShown.current.clear();
      teamLeaving.current.clear();
      return null;
    }
    const reduce =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const now = performance.now();
    const current = new Map(teamWanted.map((m) => [m.index, m] as const));
    if (!reduce)
      for (const [index, marker] of teamShown.current)
        if (!current.has(index)) teamLeaving.current.set(index, { marker, at: now });
    for (const index of current.keys()) teamLeaving.current.delete(index);
    for (const [index, l] of teamLeaving.current)
      if (now - l.at >= TEAM_FADE_MS) teamLeaving.current.delete(index);
    teamShown.current = current;
    for (const index of [...teamAppear.current.keys()])
      if (!current.has(index)) teamAppear.current.delete(index);
    let n = 0;
    for (const m of teamWanted)
      if (!teamAppear.current.has(m.index))
        teamAppear.current.set(m.index, now + (reduce ? -1000 : n++ * TEAM_STAGGER_MS));
    const markers = [...teamWanted, ...[...teamLeaving.current.values()].map((l) => l.marker)];
    if (markers.length === 0) return null;
    const progress = (index: number): number => {
      const leaving = teamLeaving.current.get(index);
      if (leaving) return Math.max(0, 1 - (performance.now() - leaving.at) / TEAM_FADE_MS);
      const at = teamAppear.current.get(index) ?? 0;
      return reduce ? 1 : Math.min(1, Math.max(0, (performance.now() - at) / TEAM_FADE_MS));
    };
    /** True while any marker is still fading in or out. */
    const animating = (): boolean =>
      markers.some((m) => {
        const p = progress(m.index);
        return teamLeaving.current.has(m.index) ? p > 0 : p < 1;
      });
    return { markers, progress, animating };
  }, [teamOn, teamWanted]);

  // Collision pins, on the tile that is the first changed tile of each side of a collision. They stay when a change
  // set is picked; they come in after the markers, and the picked change set's own pins pulse once.
  const pinMarks = useMemo<CollisionPinMark[]>(() => {
    if (!teamOn) return [];
    const pins = collisionPins(team.data, new Set(teamSets.map((c) => c.id)), (id) =>
      scene.tree.index.has(id),
    );
    return pins.flatMap((p) => {
      const index = scene.tree.index.get(p.id);
      return index === undefined ? [] : [{ index, count: p.count, tier: p.tier, sets: p.sets }];
    });
  }, [teamOn, team.data, teamSets, scene]);
  const pinsEnv = useCollisionPins(teamOn, pinMarks, teamPicked?.id ?? null);

  // Plan layer: the area's tiles, filled by confidence, inside the rings of its radius.
  const planMemory = useRef<PlanMemory | null>(null);
  const planEnv = useMemo(() => {
    if (!planDetail) {
      planMemory.current = null;
      return null;
    }
    const tree = { index: scene.tree.index, nodes: scene.nodes };
    const tiles = planTiles(tree, planDetail.estimate.area, planDetail);
    const { paint, memory } = planPaint(planMemory.current, planDetail, tiles);
    planMemory.current = memory;
    return paint;
  }, [planDetail, scene]);

  // "Color by": the workspace boxes of this map filled by their step, cross-fading over 200 ms from what was drawn.
  const healthModel = useHealthModel(data?.review ? [] : scene.nodes);
  const healthKey = JSON.stringify(healthModel?.areas.map((a) => [a.id, a.step, a.text]) ?? []);
  const healthShown = useRef<HealthPaint | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `healthKey` is the content of `healthModel`
  useEffect(() => {
    const before = healthShown.current;
    if (!before && !healthModel) return;
    const paint = healthPaint(before, healthModel);
    healthShown.current = paint;
    live.current = { ...live.current, health: paint };
    let raf = 0;
    const step = () => {
      engine.current?.redraw();
      if (paint.progress < 1) raf = requestAnimationFrame(step);
    };
    step();
    return () => cancelAnimationFrame(raf);
  }, [healthKey]);

  useEffect(() => {
    const selectedTier =
      selectedIndex === null ? -1 : kindTier((scene.tree.nodes[selectedIndex] as TreeNode).kind);
    live.current = {
      ...live.current,
      theme,
      selected: selectedIndex,
      // With the review layer on, its own colors and lines say what matters; the selection only gets its outline.
      bright: selectedIndex === null || reviewPaint ? null : brightSet(scene, selectedIndex),
      links:
        selectedIndex !== null && selectedTier > 0 && !reviewPaint
          ? selectionLinks(scene, selectedIndex)
          : [],
      showDeclared: ui.showDeclared,
      panelHover: hoverWsIndex,
      ranks: rankIndex,
      rankHover: rankHoverIndex,
      fresh: freshIndex,
      review: reviewPaint,
      team: teamEnv,
      pins: pinsEnv,
      plan: planEnv,
      highlightWs:
        selectedIndex !== null && selectedTier === 0
          ? selectedIndex
          : selectedIndex === null
            ? hoverWsIndex
            : null,
    };
    engine.current?.redraw();
  }, [
    scene,
    selectedIndex,
    theme,
    ui.showDeclared,
    hoverWsIndex,
    rankIndex,
    rankHoverIndex,
    freshIndex,
    reviewPaint,
    teamEnv,
    pinsEnv,
    planEnv,
  ]);

  // The camera, pointer handling and the draw loop, rebuilt whenever the layout changes.
  useEffect(() => {
    const box = boxRef.current;
    const canvas = canvasRef.current;
    const map = layout?.map;
    if (!box || !canvas || !layout || layout.key !== sceneKey || !map) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const geo = map;
    const tree = scene.tree;

    const cam: Camera = { scale: 1, tx: 0, ty: 0 };
    let fitScale = 1;
    let userMoved = false;
    let last: DrawResult = {
      edgeHits: [],
      groups: [],
      boxes: [],
      hiddenTitles: new Set(),
      titles: new Map(),
      titleTexts: new Map(),
      pills: [],
      labels: [],
      markers: [],
      badged: [],
      teamMarkers: [],
      pins: [],
    };
    let raf = 0;
    let anim = 0;
    let stickyTop = 0;
    let crumbKey = "";
    let zoomedPast = false;
    setZoomedIn(false);
    let hoverEdge: EdgeHit | null = null;
    /** Where the running camera animation ends; repeated zoom steps build on it, not on the half-way state. */
    let animTarget: Camera | null = null;

    const size = () => ({ w: box.clientWidth, h: box.clientHeight });
    const fitTarget = (rect: Rect, pad: FitPad) => fitCamera(rect, pad, size());
    const bounds = (): Rect => ({
      x: geo.bounds.x - 3,
      y: geo.bounds.y - 3,
      w: geo.bounds.w + 6,
      h: geo.bounds.h + 6,
    });

    /** The key sits over the canvas: count pills and titles keep clear of it. */
    const keyRects = (): Rect[] => {
      const el = wrapRef.current?.querySelector(".gc-key");
      if (!el) return [];
      const k = el.getBoundingClientRect();
      const c = canvas.getBoundingClientRect();
      return [{ x: k.left - c.left, y: k.top - c.top, w: k.width, h: k.height }];
    };

    const draw = () => {
      raf = 0;
      const { w, h } = size();
      const dpr = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const l = live.current;
      last = drawMap({
        ctx,
        w,
        h,
        scene,
        geo,
        theme: l.theme,
        cam,
        selected: l.selected,
        hovered: l.hovered,
        panelHover: l.panelHover,
        highlightWs:
          l.highlightWs ??
          (l.hovered !== null && l.selected === null ? (tree.nodes[l.hovered] as TreeNode).root : null),
        showDeclared: l.showDeclared,
        bright: l.bright,
        links: l.links,
        hoverEdge: l.hoverEdge,
        stickyTop,
        reserved: keyRects(),
        ranks: l.ranks,
        rankHover: l.rankHover,
        fresh: l.fresh,
        review: l.review,
        team: l.team,
        pins: l.pins,
        plan: l.plan,
        health: l.health,
      });
      placeBadges(healthBadges.current, scene, last, sideNavOpenRef.current);
      const remembered = lastLayout.current;
      if (remembered && remembered.map === geo) {
        remembered.cam = { ...cam };
        remembered.userMoved = userMoved;
      }
      const pastFit = cam.scale > fitScale * ZOOMED_PAST_FIT;
      if (pastFit !== zoomedPast) {
        zoomedPast = pastFit;
        setZoomedIn(pastFit);
      }
      // "You are here": the workspace and folders at the center of the open canvas area, while zoomed in or when
      // the workspace title has scrolled out of view.
      const padLeft = sideNavOpenRef.current ? 272 : FIT_INSETS.left;
      const path = locatePath(scene, geo, cam, (padLeft + (w - FIT_INSETS.right)) / 2, h / 2);
      let shown: Crumb[] | null = null;
      if (path.length > 0) {
        const ws = rootRect(geo, path[0] as number, cam);
        const titleOut = ws.y < -4 || ws.x < -4;
        if (cam.scale > fitScale * ZOOMED_PAST_FIT || titleOut)
          shown = path.slice(0, 4).map((i, k) => ({
            index: i,
            label: k === 0 ? nodeTitle(scene, i) : folderTitle(scene, i),
          }));
      }
      const nextKey = shown ? shown.map((c) => `${c.index}:${c.label}`).join("|") : "";
      if (nextKey !== crumbKey) {
        crumbKey = nextKey;
        setCrumbs(shown);
        mapView.setZoomedInto(shown ? shown.map((c) => c.label).join(" › ") : null);
      }
      const nextSticky = shown ? STICKY_BELOW_CRUMB : 0;
      if (nextSticky !== stickyTop) {
        stickyTop = nextSticky;
        requestDraw();
      }
      const next = levelForRatio(fitScale / cam.scale);
      if (box.dataset.level !== next) {
        box.dataset.level = next;
        setLevel(next);
      }
      box.dataset.ready = "true";
    };
    const requestDraw = () => {
      if (!raf) raf = requestAnimationFrame(draw);
    };

    const setCam = (c: Camera) => {
      cam.scale = c.scale;
      cam.tx = c.tx;
      cam.ty = c.ty;
      requestDraw();
    };
    const animateTo = (target: Camera, ms: number) => {
      cancelAnimationFrame(anim);
      animTarget = target;
      const from = { ...cam };
      const t0 = performance.now();
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      if (ms <= 0 || reduced) {
        animTarget = null;
        delete box.dataset.moving;
        setCam(target);
        return;
      }
      // Test hook (README media, e2e): `data-moving` is present while a camera animation runs.
      box.dataset.moving = "true";
      const step = (now: number) => {
        const t = Math.min(1, (now - t0) / ms);
        const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
        // Interpolate the scale geometrically so zooming feels even.
        const scale = from.scale * (target.scale / from.scale) ** e;
        // Keep the screen point that maps to the target center moving linearly.
        setCam({
          scale,
          tx: from.tx + (target.tx - from.tx) * e,
          ty: from.ty + (target.ty - from.ty) * e,
        });
        if (t < 1) anim = requestAnimationFrame(step);
        else {
          animTarget = null;
          delete box.dataset.moving;
        }
      };
      anim = requestAnimationFrame(step);
    };

    const fitPad = (): FitPad => ({
      top: 68,
      right: FIT_INSETS.right,
      bottom: 68,
      left: sideNavOpenRef.current ? 272 : FIT_INSETS.left,
    });
    const doFit = (animate: boolean) => {
      const target = fitTarget(bounds(), fitPad());
      fitScale = target.scale;
      userMoved = false;
      if (animate) animateTo(target, 300);
      else {
        cancelAnimationFrame(anim);
        animTarget = null;
        setCam(target);
      }
    };

    const zoomAbout = (px: number, py: number, factor: number, animate = false) => {
      const from = animate && animTarget ? animTarget : cam;
      const next = Math.min(fitScale * MAX_SCALE, Math.max(fitScale * 0.35, from.scale * factor));
      const k = next / from.scale;
      const target = { scale: next, tx: px - (px - from.tx) * k, ty: py - (py - from.ty) * k };
      userMoved = true;
      if (animate) animateTo(target, 200);
      else {
        cancelAnimationFrame(anim);
        animTarget = null;
        setCam(target);
      }
    };

    engine.current = {
      fit: (animate = true) => doFit(animate),
      zoom: (factor) => {
        const { w, h } = size();
        zoomAbout(w / 2, h / 2, factor, true);
      },
      zoomTo: (index) => {
        const pad = { top: 80, right: 60, bottom: 76, left: sideNavOpenRef.current ? 280 : 60 };
        // Headers keep their size on screen, so the cell's rectangle depends on the zoom: fit, then fit again to
        // the rectangle it has at that zoom.
        let t = fitTarget(worldRectOf(scene, geo, index, fitScale), pad);
        for (let k = 0; k < 2; k++) t = fitTarget(worldRectOf(scene, geo, index, t.scale), pad);
        userMoved = true;
        animateTo({ ...t, scale: Math.min(t.scale, fitScale * MAX_SCALE) }, 450);
      },
      zoomToGroup: (indices) => {
        // Review (#171): the change's node and its direct consumers, padded.
        const pad = { top: 80, right: 60, bottom: 76, left: sideNavOpenRef.current ? 280 : 60 };
        const t = fitGroupCamera(
          (at) => indices.map((i) => worldRectOf(scene, geo, i, at)),
          pad,
          size(),
          fitScale,
          MAX_SCALE,
        );
        userMoved = true;
        animateTo(t, 450);
      },
      redraw: requestDraw,
    };

    // ---- pointer handling -------------------------------------------------------------------------
    const local = (e: { clientX: number; clientY: number }) => {
      const r = box.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const edgeAt = (x: number, y: number): EdgeHit | null => {
      let best: EdgeHit | null = null;
      let bestD = Number.POSITIVE_INFINITY;
      for (const e of last.edgeHits) {
        const d = distanceToPolyline(x, y, e.pts);
        if (d < bestD && d <= Math.max(7, e.width / 2 + 4)) {
          best = e;
          bestD = d;
        }
      }
      return best;
    };
    /** The "(root files)" group is not a node of the repo: clicking it means its parent. */
    const realId = (i: number): string => {
      const n = tree.nodes[i] as TreeNode;
      return n.kind === GROUP_KIND && n.parent !== -1 ? (tree.nodes[n.parent] as TreeNode).id : n.id;
    };
    const describe = (i: number): string[] => {
      const n = tree.nodes[i] as TreeNode;
      const node = scene.nodes[i];
      const lines: string[] = [];
      if (n.kind === GROUP_KIND) {
        const paths = n.children.map((c) => scene.nodes[c]?.path ?? plain((tree.nodes[c] as TreeNode).id));
        const withFolders = n.children.some((c) => kindTier((tree.nodes[c] as TreeNode).kind) === 1);
        return [
          `${paths.length} ${withFolders ? "folders and files" : "loose files"} next to the main folder`,
          ...paths.slice(0, 12),
          ...(paths.length > 12 ? [`and ${paths.length - 12} more`] : []),
        ];
      }
      const fn = scene.functions[i] ?? 0;
      const files = scene.files[i] ?? 0;
      const bits = [n.kind];
      const cls = kindTier(n.kind);
      if (cls < 3) bits.push(`${fn.toLocaleString("en-US")} functions`);
      if (cls < 2 && files > 0) bits.push(`${files.toLocaleString("en-US")} files`);
      if (node?.stats?.loc) bits.push(`${node.stats.loc.toLocaleString("en-US")} lines`);
      lines.push(bits.join(" · "));
      lines.push(node?.path ?? plain(n.id));
      if (cls >= 3) lines.push(...badgeTipLines(node?.badges));
      // Review: the change, or the hop and the path to the change along the drawn lines.
      lines.push(
        ...reviewTipLines(
          live.current.review,
          i,
          (k) => scene.nodes[k]?.label ?? plain(tree.nodes[k]?.id ?? ""),
        ),
      );
      return lines;
    };
    /** The tile of the rank marker under a point (markers sit on top of the tiles), or null. */
    const markerAt = (x: number, y: number): number | null => {
      for (const m of last.markers) if (Math.hypot(x - m.x, y - m.y) <= m.r + 2) return m.index;
      return null;
    };
    const setHover = (i: number | null) => {
      if (live.current.hovered === i) return;
      live.current = { ...live.current, hovered: i };
      callbacks.current.onHover(i === null ? null : realId(i));
      requestDraw();
    };
    const setHoverEdge = (key: string | null) => {
      if (live.current.hoverEdge === key) return;
      live.current = { ...live.current, hoverEdge: key };
      requestDraw();
    };

    let drag: { x: number; y: number; tx: number; ty: number; moved: boolean; id: number } | null = null;
    holdsCamera.current = () => userMoved || drag !== null;
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY, tx: cam.tx, ty: cam.ty, moved: false, id: e.pointerId };
      box.setPointerCapture?.(e.pointerId);
      cancelAnimationFrame(anim);
      animTarget = null;
    };
    const onMove = (e: PointerEvent) => {
      if (drag && e.buttons !== 0) {
        const dx = e.clientX - drag.x;
        const dy = e.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) > 4) drag.moved = true;
        if (drag.moved) {
          userMoved = true;
          setTooltip(null);
          cam.tx = drag.tx + dx;
          cam.ty = drag.ty + dy;
          requestDraw();
        }
        return;
      }
      const { x, y } = local(e);
      const cell = markerAt(x, y) ?? pickCell(scene, geo, cam, x, y);
      const edge = cell === null ? edgeAt(x, y) : null;
      if (edge) {
        hoverEdge = edge;
        setHover(null);
        setHoverEdge(edge.key);
        const from = scene.nodes[edge.src]?.label ?? "";
        const to = scene.nodes[edge.dst]?.label ?? "";
        setTooltip({
          x,
          y,
          title: edge.declaredOnly
            ? `${from} → ${to}: declared dependency`
            : `${from} → ${to}: ${edge.weight.toLocaleString("en-US")} ${edge.weight === 1 && edge.noun === "imports" ? "import" : edge.noun}`,
          lines: edge.declared && !edge.declaredOnly ? ["also declared in package.json"] : [],
        });
        return;
      }
      hoverEdge = null;
      setHoverEdge(null);
      setHover(cell);
      box.style.cursor = cell === null ? "" : "pointer";
      if (cell === null) setTooltip(null);
      else setTooltip({ x, y, title: scene.nodes[cell]?.label ?? "", lines: describe(cell) });
    };
    const onUp = (e: PointerEvent) => {
      if (!drag) return;
      const wasDrag = drag.moved;
      drag = null;
      box.releasePointerCapture?.(e.pointerId);
      if (wasDrag) return;
      const { x, y } = local(e);
      const cell = markerAt(x, y) ?? pickCell(scene, geo, cam, x, y);
      internalSelect.current = true;
      if (cell === null && hoverEdge) return;
      callbacks.current.onSelect(cell === null ? null : realId(cell));
    };
    // The browser took the pointer back (a touch that became a gesture): the press is over and selects nothing.
    const onCancel = (e: PointerEvent) => {
      if (!drag) return;
      drag = null;
      box.releasePointerCapture?.(e.pointerId);
    };
    const onLeave = () => {
      setTooltip(null);
      setHoverEdge(null);
      setHover(null);
    };
    const onDouble = (e: MouseEvent) => {
      const { x, y } = local(e);
      const cell = pickCell(scene, geo, cam, x, y);
      if (cell === null) return;
      const id = realId(cell);
      if (callbacks.current.onDrill) callbacks.current.onDrill(id);
      else engine.current?.zoomTo(cell);
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { x, y } = local(e);
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAbout(x, y, Math.exp(-dy * 0.0016));
      setTooltip(null);
    };
    box.addEventListener("pointerdown", onDown);
    box.addEventListener("pointermove", onMove);
    box.addEventListener("pointerup", onUp);
    box.addEventListener("pointercancel", onCancel);
    box.addEventListener("pointerleave", onLeave);
    box.addEventListener("dblclick", onDouble);
    box.addEventListener("wheel", onWheel, { passive: false });

    // Test hook: write the last frame's hit geometry and a hash of the positions to `data-probe`. With
    // `{ positions: true }` as the event detail it also writes every node's position (refresh tests compare them).
    const onProbe = (e: Event) => {
      const withPositions = (e as CustomEvent<{ positions?: boolean } | null>).detail?.positions === true;
      box.dataset.probe = JSON.stringify({
        hash: hashPositions(layout.positions),
        ...(withPositions ? { positions: layout.positions } : {}),
        kept: layout.kept === true,
        generation,
        fresh: live.current.fresh.map((i) => scene.nodes[i]?.id),
        scale: cam.scale,
        fitScale,
        panelHover: live.current.panelHover === null ? null : scene.nodes[live.current.panelHover]?.id,
        hiddenTitles: [...last.hiddenTitles].map((i) => scene.nodes[i]?.id),
        titles: Object.fromEntries([...last.titles].map(([i, where]) => [scene.nodes[i]?.id, where])),
        titleTexts: Object.fromEntries([...last.titleTexts].map(([i, t]) => [scene.nodes[i]?.id, t])),
        pills: last.pills,
        markers: last.markers.map((m) => ({
          rank: m.rank,
          id: m.id,
          x: Math.round(m.x),
          y: Math.round(m.y),
          r: m.r,
        })),
        crumb: crumbKey === "" ? null : crumbKey.split("|").map((c) => c.slice(c.indexOf(":") + 1)),
        stickyTop,
        edges: last.edgeHits.map((e) => {
          const mid = e.pts[Math.floor(e.pts.length / 2)] as [number, number];
          return {
            key: e.key,
            x: mid[0],
            y: mid[1],
            weight: e.weight,
            route: e.route,
            width: e.width,
            colour: e.colour,
            crossRepo: e.crossRepo,
          };
        }),
        badged: last.badged,
        plan: last.plan
          ? {
              rings: last.plan.rings,
              tiles: last.plan.tiles.map(({ index, ...t }) => ({ id: scene.nodes[index]?.id, ...t })),
            }
          : null,
        review: reviewProbe(live.current.review, last, (i) => scene.nodes[i]?.id),
        pins: last.pins.map((p) => ({
          id: scene.nodes[p.index]?.id,
          count: p.count,
          tier: p.tier,
          x: Math.round(p.x),
          y: Math.round(p.y),
          w: Math.round(p.w),
          h: Math.round(p.h),
        })),
        team: last.teamMarkers.map((m) => ({
          id: scene.nodes[m.index]?.id,
          count: m.count,
          owners: m.owners,
          x: Math.round(m.x),
          y: Math.round(m.y),
        })),
        viewport: size(),
        reviewRects: scene.nodes.flatMap((n, i) => {
          const rv = live.current.review;
          if (!rv || !(rv.change[i] || (rv.hop[i] ?? 0) > 0)) return [];
          const r = screenRectOf(scene, geo, cam, i);
          return [{ id: n.id, x: r.x, y: r.y, w: r.w, h: r.h }];
        }),
        regions: last.boxes.map((b) => ({ id: scene.nodes[b.index]?.id, x: b.x, y: b.y, w: b.w, h: b.h })),
        // The repos on screen: containers around their workspaces, or, at the Repos level, the boxes themselves.
        groups: scene.repoLevel
          ? last.boxes.map((b) => ({
              id: scene.nodes[b.index]?.id,
              label: scene.nodes[b.index]?.label,
              x: b.x,
              y: b.y,
              w: b.w,
              h: b.h,
            }))
          : last.groups,
      });
    };
    box.addEventListener("codeplumb:probe", onProbe);

    // A canvas that changed size a lot (the inspector opened, the window was resized) gets a layout made for its
    // new size, so titles and gaps keep their readable size. Otherwise the camera just refits.
    let relayoutTimer: ReturnType<typeof setTimeout> | undefined;
    let sized = size();
    const resizeObserver = new ResizeObserver(() => {
      setTooltip(null);
      const { w, h } = size();
      const fw = Math.max(400, w - (sideNavOpenRef.current ? 280 : 32));
      const fh = Math.max(300, h - 88);
      const made = layoutViewport.current;
      const changed =
        w > 0 &&
        h > 0 &&
        (!made || Math.abs(fw - made.w) / made.w > 0.12 || Math.abs(fh - made.h) / made.h > 0.12);
      if (!userMoved) doFit(false);
      else {
        // What was in the middle (a selected node) stays in the middle. On every resize, so that opening a panel and
        // closing it again ends where it began.
        const from = animTarget ?? cam;
        const dx = (w - sized.w) / 2;
        const dy = (h - sized.h) / 2;
        cancelAnimationFrame(anim);
        animTarget = null;
        delete box.dataset.moving;
        if (drag) {
          drag.tx += dx;
          drag.ty += dy;
        }
        setCam({ scale: from.scale, tx: from.tx + dx, ty: from.ty + dy });
      }
      sized = { w, h };
      if (changed && !userMoved) {
        clearTimeout(relayoutTimer);
        relayoutTimer = setTimeout(() => {
          // The same rule before the work starts: a zoom or a press since the resize keeps this layout.
          if (holdsCamera.current()) return;
          forSize.current = true;
          setTick((t) => t + 1);
        }, 160);
      }
    });
    resizeObserver.observe(box);

    doFit(false);
    // A refresh keeps the camera where the user left it (the layout is kept too).
    const before = lastLayout.current;
    if (layout.kept && before?.map === geo && before.cam && before.userMoved) {
      setCam(before.cam);
      userMoved = true;
    }
    box.dataset.nodes = String(tree.nodes.length);
    box.dataset.mosaic = String(scene.mosaic);
    requestDraw();

    return () => {
      delete box.dataset.ready;
      mapView.setZoomedInto(null);
      cancelAnimationFrame(raf);
      cancelAnimationFrame(anim);
      clearTimeout(relayoutTimer);
      resizeObserver.disconnect();
      box.removeEventListener("pointerdown", onDown);
      box.removeEventListener("pointermove", onMove);
      box.removeEventListener("pointerup", onUp);
      box.removeEventListener("pointercancel", onCancel);
      box.removeEventListener("pointerleave", onLeave);
      box.removeEventListener("dblclick", onDouble);
      box.removeEventListener("wheel", onWheel);
      box.removeEventListener("codeplumb:probe", onProbe);
      engine.current = null;
    };
  }, [layout, scene, sceneKey, generation]);

  // Redraws while the dashed outline of a picked session fades in.
  useEffect(() => {
    const dashed = reviewPaint?.dashed;
    if (!dashed) return;
    let raf = 0;
    const step = () => {
      engine.current?.redraw();
      if (dashed.alpha() < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [reviewPaint]);

  // Redraws while the Team markers fade in.
  useEffect(() => {
    if (!teamEnv) return;
    let raf = 0;
    const step = () => {
      engine.current?.redraw();
      if (teamEnv.animating()) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [teamEnv]);

  // Redraws while the collision pins come in and pulse.
  useEffect(() => {
    if (!pinsEnv) return;
    let raf = 0;
    const step = () => {
      engine.current?.redraw();
      if (pinsEnv.animating()) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [pinsEnv]);

  // Redraws while the planned area fades in and its rings move.
  useEffect(() => {
    if (!planEnv) return;
    let raf = 0;
    const step = () => {
      engine.current?.redraw();
      if (planEnv.animating()) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [planEnv]);

  // Selecting from outside the canvas (search, inspector, deep link) brings the node into view.
  useEffect(() => {
    if (selectedIndex === null) return;
    if (internalSelect.current) {
      internalSelect.current = false;
      return;
    }
    // A change selected in the review: fit it and its direct consumers, so the lines between them stay in view.
    if (fitKey !== "") {
      engine.current?.zoomToGroup([selectedIndex, ...fitKey.split(",").map(Number)]);
      return;
    }
    engine.current?.zoomTo(selectedIndex);
  }, [selectedIndex, fitKey]);

  // "Largest files": a click on a row asks the canvas to zoom to that file (even when it is already selected).
  const { focusFile, focusNonce } = useRankView();
  const seenFocus = useRef(focusNonce);
  useEffect(() => {
    if (focusNonce === seenFocus.current) return;
    seenFocus.current = focusNonce;
    const index = focusFile ? scene.tree.index.get(focusFile) : undefined;
    if (index !== undefined) engine.current?.zoomTo(index);
  }, [focusFile, focusNonce, scene]);

  // Keyboard: + / - zoom, 0 fits, Esc clears the selection.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target;
      if (
        t instanceof HTMLElement &&
        (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)
      )
        return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "+" || e.key === "=") engine.current?.zoom(1.6);
      else if (e.key === "-" || e.key === "_") engine.current?.zoom(1 / 1.6);
      else if (e.key === "0") engine.current?.fit(true);
      // With the inspector hidden behind the Plan layer, Escape leaves the selection that its panel names.
      else if (e.key === "Escape" && !inspectorHidden()) callbacks.current.onSelect(null);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Test and automation hook: zoom to a node by id without touching the pointer.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const handler = (e: Event) => {
      const id = (e as CustomEvent<{ id: string }>).detail?.id;
      const index = id ? scene.tree.index.get(id) : undefined;
      if (index !== undefined) engine.current?.zoomTo(index);
    };
    el.addEventListener("codeplumb:zoom-to", handler);
    return () => el.removeEventListener("codeplumb:zoom-to", handler);
  }, [scene]);

  const relayout = useCallback(() => {
    fromScratch.current = true;
    setLayout(null);
    setTick((t) => t + 1);
  }, []);

  // Refit when SideNav opens or collapses (unless the user has manually panned/zoomed).
  const prevNavOpen = useRef(state.sideNavOpen);
  useEffect(() => {
    if (state.sideNavOpen === prevNavOpen.current) return;
    prevNavOpen.current = state.sideNavOpen;
    if (!lastLayout.current?.userMoved) engine.current?.fit(false);
  }, [state.sideNavOpen]);

  const busy = !layout || layout.key !== sceneKey;
  const scheme = theme.scheme ?? currentScheme();
  const hideTests = getBool(route.filters, "hideTests", true);
  const hasRanked = rankIndex.length > 0;
  const legendNode = useMemo(
    () => (
      <>
        <MapKeyBody level={route.level} hideTests={hideTests} ranked={hasRanked} />
        {!panelLegend && <Legend scene={scene} scheme={scheme} level={level} embedded />}
      </>
    ),
    [route.level, hideTests, hasRanked, panelLegend, scene, scheme, level],
  );
  const statusText = error
    ? `Layout failed: ${error}`
    : busy
      ? `Laying out ${nodes.length.toLocaleString("en-US")} nodes…`
      : debug
        ? `${layout.strategy} · ${layout.ms} ms · ${level} zoom`
        : null;
  const extraControl = useMemo(
    () =>
      view === "project-map" && !data?.review ? (
        <>
          <PlanLayerToggle />
          <TeamLayerToggle />
        </>
      ) : null,
    [view, data?.review],
  );
  const cameraActions = useMemo(
    () => ({
      zoomIn: () => engine.current?.zoom(1.6),
      zoomOut: () => engine.current?.zoom(1 / 1.6),
      fit: () => engine.current?.fit(true),
      relayout,
      extra: extraControl,
      legend: legendNode,
      foldKey: zoomedIn,
      status: statusText,
    }),
    [relayout, extraControl, legendNode, zoomedIn, statusText],
  );
  useRegisterCamera(cameraActions);

  return (
    <div
      className={planOn ? "gc gc-map team-on plan-on" : teamOn ? "gc gc-map team-on" : "gc gc-map"}
      ref={wrapRef}
      data-testid="graph-canvas"
    >
      <canvas ref={canvasRef} className="gc-under" />
      <div
        ref={boxRef}
        className="gc-sigma"
        role="img"
        aria-label={`Map of ${nodes.length} nodes and ${edges.length} links. Press plus or minus to zoom, 0 to fit, Escape to clear.`}
      />
      {crumbs && (
        <GlassSurface variant="bar" className="gc-crumb" data-testid="map-crumb">
          <Breadcrumb
            items={crumbs.map((c) => ({
              label: (
                <button
                  type="button"
                  title={`Zoom to ${c.label}`}
                  onClick={() => engine.current?.zoomTo(c.index)}
                >
                  {c.label}
                </button>
              ),
              current: "location",
            }))}
          />
        </GlassSurface>
      )}
      <HealthOverlay model={healthModel} register={registerBadge} />
      <AnimatePresence>{teamOn && <TeamLayerPanel key="team-panel" />}</AnimatePresence>
      <AnimatePresence>{planOn && <PlanPanel key="plan-panel" />}</AnimatePresence>
      {tooltip && (
        <div className="gc-tooltip" role="tooltip" style={{ left: tooltip.x + 14, top: tooltip.y + 14 }}>
          <strong>{tooltip.title}</strong>
          {tooltip.lines.map((l) => (
            <div key={l}>{l}</div>
          ))}
        </div>
      )}
    </div>
  );
}

/** How long the "Color by" colors take to cross-fade. */
const HEALTH_FADE_MS = 200;

type HealthPaint = NonNullable<DrawEnv["health"]>;

/** The paint that leaves `before` for `model`; `progress` reads the clock, and is 1 at once under reduced motion. */
function healthPaint(before: HealthPaint | null, model: HealthModel | null): HealthPaint {
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const start = performance.now();
  return {
    from: before?.to ?? new Map(),
    to: new Map(model?.areas.map((a) => [a.id, a.step])),
    // About 7px a character at 12px bold, plus the badge's padding and a gap.
    reserve: new Map(model?.areas.map((a) => [a.id, a.text.length * 7 + 22])),
    get progress() {
      return reduced ? 1 : Math.min(1, (performance.now() - start) / HEALTH_FADE_MS);
    },
  };
}

/** Puts each value badge in the top-right corner of its box, under the Team marker when the box has one. */
function placeBadges(
  badges: ReadonlyMap<string, HTMLElement>,
  scene: Scene,
  drawn: DrawResult,
  sideNavOpen: boolean,
): void {
  if (badges.size === 0) return;
  const boxes = new Map(drawn.boxes.map((b) => [scene.nodes[b.index]?.id, b]));
  const marked = new Set(drawn.teamMarkers.map((m) => scene.nodes[m.index]?.id));
  for (const [id, el] of badges) {
    const box = boxes.get(id);
    // A box off screen (or behind the side nav) has no badge.
    const shown = box !== undefined && box.x + box.w > (sideNavOpen ? 272 : 0);
    el.style.display = shown ? "" : "none";
    if (box) el.style.transform = `translate(${box.x + box.w - 6}px, ${box.y + (marked.has(id) ? 34 : 6)}px)`;
  }
}

/** How long the dashed outline of a picked session takes to fade in. */
const DASH_FADE_MS = 150;

/** A fade from now: 0 at the start, 1 after 150 ms, and 1 at once under reduced motion. */
function dashFade(): { alpha(): number } {
  const reduce =
    typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const start = performance.now();
  return { alpha: () => (reduce ? 1 : Math.min(1, Math.max(0, (performance.now() - start) / DASH_FADE_MS))) };
}

/** Test hook: what the review layer marked and what the last frame drew of it, by node id. */
function reviewProbe(rv: ReviewPaintEnv | null, last: DrawResult, id: (i: number) => string | undefined) {
  if (!rv) return null;
  return {
    changed: rv.change.flatMap((c, i) => (c ? [{ id: id(i), change: c }] : [])),
    affected: [...rv.hop].flatMap((h, i) => (h > 0 ? [{ id: id(i), hop: h }] : [])),
    lit: [...rv.lit].filter((x) => x === 1).length,
    drawn: last.review
      ? {
          changed: last.review.changed,
          affected: last.review.affected,
          faded: last.review.faded,
          named: last.review.named.map(id),
          ...(last.review.reach === undefined
            ? {}
            : { reach: last.review.reach, hubs: (last.review.hubs ?? []).map(id) }),
          ...(last.review.dashed === undefined
            ? {}
            : { dashed: last.review.dashed.map(id), dashedAlpha: last.review.dashedAlpha }),
          links: last.review.links.map((l) => ({
            src: id(l.src),
            dst: id(l.dst),
            change: l.change,
            colour: l.colour,
            ...(l.soft ? { soft: true } : {}),
          })),
        }
      : null,
  };
}
