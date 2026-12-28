// Drawing and hit testing for the project map: workspace boxes, the treemap inside them, routed workspace links
// and the links of the selected cell. Everything is drawn on one 2D canvas; cells smaller than two pixels and
// cells outside the viewport are skipped, which keeps 30k-function maps smooth.

import { Alert02Icon } from "@hugeicons/core-free-icons";
import { drawBadgeMarks, m2Spec } from "../badges.ts";
import { STEP_MIX } from "../health.ts";
import { isRootWorkspaceId } from "../ids.ts";
import { decollideMarkers } from "../rankedFiles/markers.ts";
import type { LayerPaint } from "../views/reviewModel.ts";
import { GROUP_KIND, kindTier, type TreeNode } from "./hierarchy.ts";
import {
  actualInner,
  type Cam,
  FONT,
  fnCount,
  folderStrip,
  headPx,
  mapChild,
  normInner,
  REPO_GROUP_PAD,
  rectAt,
  rootRect,
  screenRectOf,
  setStripMeasure,
  WS_HEAD_MAX,
} from "./mapGeom.ts";
import { drawPlanLayer, type PlanDrawn, type PlanPaint } from "./planPaint.ts";
import { edgeNoun, folderTitle, nodeTitle, type Scene, subtitleParts } from "./scene.ts";
import {
  type CanvasTheme,
  contrastRatio,
  hexToRgba,
  inkAgainst,
  kindColor,
  labelInk,
  mix,
  workspaceColor,
} from "./style.ts";
import { fitCellLabel, fitFileLabel, fitLargestFileLabel, wrapText } from "./treemap.ts";
import type { MapGeometry, Rect } from "./types.ts";

export type Camera = Cam;

/** A link between two cells, drawn as a thin curve when one of them is selected. */
export interface CellLink {
  src: number;
  dst: number;
  weight: number;
}

export interface DrawEnv {
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
  scene: Scene;
  geo: MapGeometry;
  theme: CanvasTheme;
  cam: Camera;
  selected: number | null;
  hovered: number | null;
  /** Workspace whose links are shown in full (hovered, selected or picked in the left panel). */
  highlightWs: number | null;
  /** Workspace whose row the pointer is over in the left panel: its box is outlined and the others recede. */
  panelHover?: number | null;
  showDeclared: boolean;
  bright: Set<number> | null;
  links: CellLink[];
  hoverEdge: string | null;
  /** Folder strips that are partly scrolled out stick to this y (0, or lower to keep clear of the breadcrumb). */
  stickyTop?: number;
  /** Screen rectangles (the key) that count pills and titles keep clear of. */
  reserved?: Rect[];
  /**
   * "Color by": workspaces filled by their step instead of their own color. `progress` cross-fades from `from` to
   * `to`, both keyed by node id; a workspace absent from a map has its usual color.
   */
  health?: {
    from: ReadonlyMap<string, number>;
    to: ReadonlyMap<string, number>;
    progress: number;
    /** Width the title leaves for the value badge, by node id. */
    reserve: ReadonlyMap<string, number>;
  } | null;
  /** Rank markers (Files level): the largest files, numbered from 1; `index` is the file's tree index. */
  ranks?: { index: number; rank: number }[];
  /** Tree index of the file the pointer is over in the "Largest files" list: its tile and marker are highlighted. */
  rankHover?: number | null;
  /** Tree indices of the cells the last refresh added or changed: outlined until the next refresh. */
  fresh?: readonly number[];
  /**
   * Review layer (#167): unlit cells fade back (low opacity, desaturated) in their usual place, changed cells take
   * their change's color, hop-1 callers a soft tint, and lines join changed cells to their callers.
   */
  review?: ReviewPaintEnv | null;
  /** Plan layer: the planned area's tiles and the rings of its blast radius. */
  plan?: PlanPaint | null;
  /**
   * Team layer: a marker on the top-right corner of each workspace box holding changed nodes of open change sets
   * (the owners' initials and the count). `progress(index)` is how far the appearance of the marker on that tree index has run (0 to 1).
   */
  team?: { markers: TeamAreaMarker[]; progress(index: number): number } | null;
  /**
   * Team layer: a collision pin (a warning icon and the count) on the tile that is the first changed tile of one side
   * of a collision. `progress(index)` is how far its appearance has run (0 to 1) and `pulse(index)` the scale of its
   * one pulse when its change set was picked (1 when none is running).
   */
  pins?: {
    pins: CollisionPinMark[];
    progress(index: number): number;
    pulse(index: number): number;
  } | null;
}

/** One collision pin: `index` is the tile's tree index. */
export interface CollisionPinMark {
  index: number;
  count: number;
  tier: "direct" | "potential" | "reachable";
  /** The change sets on either side of the collisions the pin stands for. */
  sets: string[];
}

/** A collision pin as drawn, in screen px (test hook). */
export interface CollisionPinDrawn extends CollisionPinMark {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One workspace's Team marker: `index` is the workspace's tree index. */
export interface TeamAreaMarker {
  index: number;
  count: number;
  owners: string[];
  /** The chip behind each owner's initial and the letter on it (same order as `owners`). */
  chips: { bg: string; ink: string }[];
}

/** A Team marker as drawn, in screen px (test hook). */
export interface TeamMarkerDrawn {
  index: number;
  count: number;
  owners: string[];
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The review layer as the draw loop needs it: tree indices plus the theme's colors. */
export interface ReviewPaintEnv extends LayerPaint {
  colours: Record<string, string>;
  /**
   * Team layer: 1 for a node the change set reaches 4 or more calls away (a faint tint and a dashed outline), 2 for a
   * node of a nearer tier that is reached through a hub (its tier's tint and the dashed outline). Lit like any marked node.
   */
  reach?: Uint8Array;
  /** Team layer: what to print on a reachable node that is reached through a hub ("through hub Card"). */
  hubLabel?: ReadonlyMap<number, string>;
  /**
   * Team layer, a picked agent session: its changed leaves get a dashed outline (pushed work keeps the solid one).
   * `alpha()` is how far its 150 ms fade-in has run, 0 to 1.
   */
  dashed?: { alpha(): number };
}

/** What the last frame drew of the review layer (test hook). */
export interface ReviewDrawn {
  changed: number;
  affected: number;
  faded: number;
  links: { src: number; dst: number; change: string; colour: string; soft?: boolean }[];
  /** Changed or affected leaves that got a name label this frame. */
  named: number[];
  /** Team layer: reachable leaves drawn with the dashed outline. */
  reach?: number;
  /** Team layer: the "through hub" lines printed on reachable leaves, by node index. */
  hubs?: number[];
  /** Team layer: the changed leaves of a picked session drawn with the dashed outline, by node index. */
  dashed?: number[];
  /** Team layer: the opacity the dashed outlines were drawn at (0 to 1). */
  dashedAlpha?: number;
}

/** A rank marker as drawn: a numbered circle on (or beside) the tile of one of the largest files. */
export interface RankMarker {
  rank: number;
  index: number;
  id: string;
  x: number;
  y: number;
  r: number;
}

/** Marker radius in px (an 18px circle). */
export const MARKER_R = 9;

export interface EdgeHit {
  key: string;
  src: number;
  dst: number;
  weight: number;
  noun: string;
  /** The pair has a declared (package.json) dependency as well. */
  declared: boolean;
  declaredOnly: boolean;
  pts: [number, number][];
  /** The two ends are in different repos: the line is dashed. */
  crossRepo: boolean;
  /** The routed polyline itself (screen px, as drawn), for tests. */
  route: [number, number][];
  width: number;
  /** The line color (the importing workspace's), for tests. */
  colour: string;
  /** Opacity the line was drawn with, and the arrowhead's length in px. */
  alpha: number;
  head: number;
}

export interface DrawResult {
  edgeHits: EdgeHit[];
  /** Screen rectangle and label of every repo container that is on screen. */
  groups: { id: string; label: string; x: number; y: number; w: number; h: number }[];
  /** Screen rectangle of every workspace box that is on screen. */
  boxes: { index: number; x: number; y: number; w: number; h: number }[];
  /** Workspaces whose title was neither inside nor beside the box. */
  hiddenTitles: Set<number>;
  /** Where each workspace title went: inside its box, beside it, or nowhere (shown on hover only). */
  titles: Map<number, "inside" | "beside" | "hidden">;
  /** The text drawn as each workspace's title (name lines joined, or the text beside the box). */
  titleTexts: Map<number, string>;
  /** Count pills that were drawn: the link key, the number shown (import count) and the full text. */
  pills: { key: string; count: string; text: string; x: number; y: number; w: number; h: number }[];
  /** The text printed on every folder strip and file cell: `cellW` is the cell's width on screen. */
  labels: { id: string; kind: "folder" | "file"; cellW: number; lines: string[]; box?: Rect }[];
  /** The rank markers that were drawn (center and radius in px), in rank order. */
  markers: RankMarker[];
  /** Function tiles that got M2 badge marks (ids and badge names), for tests. */
  badged: { id: string; badges: string[] }[];
  /** Review layer counts of the frame (cells on screen), when the layer is on. */
  review?: ReviewDrawn;
  /** What the Plan layer drew, when it is on. */
  plan?: PlanDrawn;
  /** The Team markers that were drawn. */
  teamMarkers: TeamMarkerDrawn[];
  /** The collision pins that were drawn. */
  pins: CollisionPinDrawn[];
}

export { FONT };
/** Cells smaller than this on screen (either side) are not drawn. */
export const MIN_CELL_PX = 2;
const MIN_TITLE_PX = 11;
/** Up to this many visible arrows, every arrow gets a count pill; above it only the heaviest few do. */
export const MAX_NUMBERED_ARROWS = 40;
const PILL_PX = 12;
const PILL_MINOR_PX = 11;
/** Strength of the file mosaic at the Folders level, against the file cells of the Files level. */
const MOSAIC_ALPHA = 0.45;

type Pt = [number, number];

/** The colors one workspace's box and cells are drawn with. */
interface Tint {
  colour: string;
  box: string;
  folder: [string, string];
  band: [string, string, string];
  file: [string, string];
  sep: string;
  ink: string;
  /** The smaller second lines: a box's detail line and a file's function count. */
  sub: string;
}

/** The fills of a workspace at a health step: the accent in `STEP_MIX` strength, cells a little lighter than the box. */
export function stepTint(theme: CanvasTheme, step: number, base: Tint): Tint {
  // The strongest fill that text still reads on at 4.5:1; the three folder strips stay 0.04 apart under it.
  const top = theme.scheme === "light" ? 0.64 : 0.58;
  const amount = STEP_MIX[step] ?? STEP_MIX[0];
  const accent = (a: number) => mix(theme.accent, theme.surface, a);
  const box = accent(amount);
  const tile = (a: number) => mix(box, theme.surface, a);
  return {
    colour: accent(0.65),
    box,
    folder: [tile(0.8), tile(0.9)],
    band: [
      accent(Math.min(amount + 0.06, top - 0.08)),
      accent(Math.min(amount + 0.1, top - 0.04)),
      accent(Math.min(amount + 0.14, top)),
    ],
    file: [tile(0.6), tile(0.72)],
    sep: base.sep,
    ink: theme.text,
    sub: theme.text,
  };
}

/** `base`, or its "Color by" version, part way through the cross-fade. */
function healthTint(env: DrawEnv, id: string, base: Tint): Tint {
  const health = env.health;
  if (!health) return base;
  const at = (step: number | undefined) => (step === undefined ? base : stepTint(env.theme, step, base));
  const a = at(health.from.get(id));
  const b = at(health.to.get(id));
  const p = health.progress;
  if (p >= 1) return b;
  const blend = (x: string, y: string) => mix(y, x, p);
  return {
    colour: blend(a.colour, b.colour),
    box: blend(a.box, b.box),
    folder: [blend(a.folder[0], b.folder[0]), blend(a.folder[1], b.folder[1])],
    band: [blend(a.band[0], b.band[0]), blend(a.band[1], b.band[1]), blend(a.band[2], b.band[2])],
    file: [blend(a.file[0], b.file[0]), blend(a.file[1], b.file[1])],
    sep: base.sep,
    ink: blend(a.ink, b.ink),
    sub: blend(a.sub, b.sub),
  };
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/** Layout rectangle of a node (normalized for cells inside a workspace box; see `mapGeom.ts`). */
export function rectOf(geo: MapGeometry, i: number): Rect {
  return rectAt(geo, i);
}

export function distanceToPolyline(px: number, py: number, pts: [number, number][]): number {
  let best = Number.POSITIVE_INFINITY;
  for (let k = 0; k < pts.length - 1; k++) {
    const [x0, y0] = pts[k] as [number, number];
    const [x1, y1] = pts[k + 1] as [number, number];
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / len2));
    best = Math.min(best, Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy)));
  }
  return best;
}

function densify(pts: Pt[], step: number): Pt[] {
  const out: Pt[] = [pts[0] as Pt];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1] as Pt;
    const b = pts[i] as Pt;
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
    for (let k = 1; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  return out;
}

function strokeRounded(ctx: CanvasRenderingContext2D, pts: Pt[], radius: number): void {
  const first = pts[0] as Pt;
  ctx.beginPath();
  ctx.moveTo(first[0], first[1]);
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1] as Pt;
    const b = pts[i] as Pt;
    const c = pts[i + 1] as Pt;
    // The first and last leg are short (they hold the start dot and the arrowhead): small corners there.
    const r = Math.min(
      i === 1 || i === pts.length - 2 ? 5 : radius,
      radius,
      Math.hypot(b[0] - a[0], b[1] - a[1]) / 2,
      Math.hypot(c[0] - b[0], c[1] - b[1]) / 2,
    );
    ctx.arcTo(b[0], b[1], c[0], c[1], r);
  }
  const last = pts[pts.length - 1] as Pt;
  ctx.lineTo(last[0], last[1]);
  ctx.stroke();
}

function arrowHead(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  angle: number,
  size: number,
  outline = false,
): void {
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x - Math.cos(angle - 0.38) * size, y - Math.sin(angle - 0.38) * size);
  ctx.lineTo(x - Math.cos(angle + 0.38) * size, y - Math.sin(angle + 0.38) * size);
  ctx.closePath();
  ctx.fill();
  if (outline) ctx.stroke();
}

const overlaps = (a: Rect, b: Rect, gap = 0): boolean =>
  a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;

/** Width in px of an edge: grows with the square root of the weight, at most 8 (lanes are 10px apart). */
export function edgeWidth(weight: number): number {
  return Math.min(8, Math.max(1, 0.8 + 0.3 * Math.sqrt(weight)));
}

/** Workspace boxes smaller than this on screen show their title and counts only; the tiles appear on zoom. */
export const TINY_BOX_W = 160;
export const TINY_BOX_H = 90;
export const isTinyBox = (r: { w: number; h: number }): boolean => r.w < TINY_BOX_W || r.h < TINY_BOX_H;

/** The deepest cell under a screen point (cells under two pixels are not pickable), or null. */
export function pickCell(scene: Scene, geo: MapGeometry, cam: Camera, px: number, py: number): number | null {
  const tree = scene.tree;
  const has = (r: Rect): boolean => px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
  let cur = -1;
  let rect: Rect = { x: 0, y: 0, w: 0, h: 0 };
  for (const r of scene.roots) {
    const rr = rootRect(geo, r, cam);
    if (has(rr)) {
      cur = r;
      rect = rr;
      break;
    }
  }
  if (cur === -1) return null;
  if (isTinyBox(rect)) return cur; // its tiles are not drawn, so they are not pickable either
  for (;;) {
    const kids = (tree.nodes[cur] as TreeNode).children;
    if (kids.length === 0) break;
    const norm = normInner(scene, geo, cur);
    const act = actualInner(scene, geo, cur, rect, cam.scale);
    let next = -1;
    let nextRect = rect;
    for (const c of kids) {
      const cr = mapChild(geo, c, norm, act);
      if (has(cr)) {
        next = c;
        nextRect = cr;
        break;
      }
    }
    if (next === -1 || Math.min(nextRect.w, nextRect.h) < MIN_CELL_PX) break;
    if (scene.mosaic && kindTier((tree.nodes[next] as TreeNode).kind) === 2) break; // decorative, not pickable
    cur = next;
    rect = nextRect;
  }
  // A folder that is not drawn (the lone child of its parent) is never the answer: its parent is.
  while (scene.skipped[cur] && (tree.nodes[cur] as TreeNode).parent !== -1)
    cur = (tree.nodes[cur] as TreeNode).parent;
  return cur;
}

/**
 * The workspace and the folders (those that are drawn, outermost first) that contain a screen point: the "you are
 * here" path of the breadcrumb. Empty when the point is outside every box. Stops at files and at "(other)" groups.
 */
export function locatePath(scene: Scene, geo: MapGeometry, cam: Camera, px: number, py: number): number[] {
  const tree = scene.tree;
  const has = (r: Rect): boolean => px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
  let cur = -1;
  let rect: Rect = { x: 0, y: 0, w: 0, h: 0 };
  for (const r of scene.roots) {
    const rr = rootRect(geo, r, cam);
    if (has(rr)) {
      cur = r;
      rect = rr;
      break;
    }
  }
  if (cur === -1) return [];
  const path = [cur];
  if (isTinyBox(rect)) return path;
  for (;;) {
    const norm = normInner(scene, geo, cur);
    const act = actualInner(scene, geo, cur, rect, cam.scale);
    let next = -1;
    let nextRect = rect;
    for (const c of (tree.nodes[cur] as TreeNode).children) {
      const cr = mapChild(geo, c, norm, act);
      if (has(cr)) {
        next = c;
        nextRect = cr;
        break;
      }
    }
    if (next === -1) break;
    const node = tree.nodes[next] as TreeNode;
    if (kindTier(node.kind) !== 1 || node.kind === GROUP_KIND) break;
    if (!scene.skipped[next]) path.push(next);
    cur = next;
    rect = nextRect;
  }
  return path;
}

export function drawMap(env: DrawEnv): DrawResult {
  const { ctx, w, h, scene, geo, theme, cam } = env;
  const tree = scene.tree;
  const light = theme.scheme === "light";
  const result: DrawResult = {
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
  ctx.clearRect(0, 0, w, h);
  ctx.textBaseline = "top";
  ctx.textAlign = "left";

  const measureCache = new Map<string, number>();
  const measure = (font: string, text: string): number => {
    const key = `${font}|${text}`;
    let v = measureCache.get(key);
    if (v === undefined) {
      ctx.font = font;
      v = ctx.measureText(text).width;
      measureCache.set(key, v);
    }
    return v;
  };

  // Per-workspace colors, computed once per frame. Siblings alternate between two close tints (by index), so
  // neighboring cells read as separate cells in both themes; folder strips get a little stronger per depth.
  const tints = new Map<number, Tint>();
  const tintOf = (root: number): Tint => {
    let t = tints.get(root);
    if (!t) {
      const colour = workspaceColor(scene.rootRank.get(root) ?? 0, theme.scheme);
      const m = (amount: number) => mix(colour, theme.surface, amount);
      t = {
        colour,
        box: m(light ? 0.08 : 0.13),
        folder: light ? [m(0.3), m(0.38)] : [m(0.32), m(0.44)],
        // Solid bands, darker than the tiles under them (light) or the folder fills (dark).
        band: light ? [m(0.62), m(0.72), m(0.8)] : [m(0.58), m(0.68), m(0.78)],
        file: light ? [m(0.18), m(0.27)] : [m(0.2), m(0.32)],
        sep: light ? hexToRgba("#ffffff", 0.95) : hexToRgba("#06080b", 0.85),
        ink: labelInk(colour, theme.scheme),
        sub: light ? "#3d4756" : theme.muted,
      };
      t = healthTint(env, scene.nodes[root]?.id ?? "", t);
      tints.set(root, t);
    }
    return t;
  };
  // Link ink: the workspace color moved toward black (light) or white (dark) just far enough for 3:1 against the
  // canvas (lines) and 4.5:1 against the pill background (numbers).
  const inks = new Map<number, { line: string; text: string }>();
  const linkInk = (root: number): { line: string; text: string } => {
    let k = inks.get(root);
    if (!k) {
      // The workspace's own color, also while its box is colored by health: the link says who imports.
      const colour = workspaceColor(scene.rootRank.get(root) ?? 0, theme.scheme);
      k = {
        line: inkAgainst(colour, theme.bg, theme.scheme, 3),
        text: inkAgainst(colour, theme.surface, theme.scheme, 4.5),
      };
      inks.set(root, k);
    }
    return k;
  };
  const kindCache = new Map<string, string>();
  const kindOf = (kind: string): string => {
    let c = kindCache.get(kind);
    if (!c) {
      c = kindColor(kind, theme.scheme);
      kindCache.set(kind, c);
    }
    return c;
  };

  const panelHover = env.panelHover != null && env.panelHover < tree.nodes.length ? env.panelHover : null;
  const rv = env.review && env.review.lit.length === tree.nodes.length ? env.review : null;
  const drawn: ReviewDrawn | undefined = rv
    ? {
        changed: 0,
        affected: 0,
        faded: 0,
        links: [],
        named: [],
        ...(rv.reach ? { reach: 0, hubs: [] } : {}),
        ...(rv.dashed ? { dashed: [], dashedAlpha: rv.dashed.alpha() } : {}),
      }
    : undefined;
  /** A changed or affected cell of the review layer: it gets a name whenever any label fits (#173). */
  const reviewNamed = (i: number): boolean =>
    rv !== null && (rv.change[i] !== null || (rv.hop[i] ?? 0) > 0 || !!rv.reach?.[i]);
  if (drawn) result.review = drawn;
  const dimmed = (i: number): boolean =>
    (env.bright !== null && !env.bright.has(i)) ||
    (panelHover !== null && (tree.nodes[i] as TreeNode).root !== panelHover) ||
    (rv !== null && !rv.lit[i]);
  /** Review layer: the fill of cell `i` (a leaf takes its change's color or the caller tint; the rest go gray). */
  const reviewFill = (i: number, base: string, leaf: boolean): string => {
    if (!rv) return base;
    if (!rv.lit[i]) {
      if (drawn && leaf) drawn.faded++;
      return fadeColour(base, theme.surface);
    }
    const ch = rv.change[i];
    if (ch && leaf) {
      if (drawn) drawn.changed++;
      return rv.colours[ch] ?? base;
    }
    if (rv.reach?.[i] === 1 && leaf) {
      if (drawn) drawn.reach = (drawn.reach ?? 0) + 1;
      return mix(rv.colours.affected ?? base, base, 0.12);
    }
    const hop = rv.hop[i] ?? 0;
    if (hop > 0 && leaf) {
      if (drawn) drawn.affected++;
      return mix(rv.colours.affected ?? base, base, hop === 1 ? 0.55 : 0.25);
    }
    return base;
  };
  /** Text on a cell filled with a change color: black or white, whichever reads better. */
  const inkOnChange = (i: number, fallback: string): string => {
    const ch = rv && (tree.nodes[i] as TreeNode).children.length === 0 ? rv.change[i] : null;
    const c = ch ? rv?.colours[ch] : undefined;
    if (!c) return fallback;
    return contrastRatio(c, "#ffffff") >= contrastRatio(c, "#111418") ? "#ffffff" : "#111418";
  };

  /**
   * Team layer: the dashed outline of a changed leaf of a picked session (it fades in), or of a reachable leaf (4 or
   * more calls away, or through a hub).
   */
  const reachOutline = (i: number, x: number, y: number, pw: number, ph: number): void => {
    if (!rv?.lit[i] || pw < 4 || ph < 4) return;
    if (rv.dashed && rv.change[i]) {
      ctx.save();
      ctx.globalAlpha = rv.dashed.alpha();
      // The ink that reads on the change's fill, so the dashes show on any color.
      ctx.strokeStyle = inkOnChange(i, "#ffffff");
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 3]);
      ctx.strokeRect(x + 1.5, y + 1.5, pw - 3, ph - 3);
      ctx.restore();
      drawn?.dashed?.push(i);
      return;
    }
    if (!rv.reach?.[i]) return;
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = rv.colours.affected ?? theme.accent;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(x + 1, y + 1, pw - 2, ph - 2);
    ctx.restore();
  };

  // The largest file of each folder (most functions, then first in order) gets a third chance at a label.
  const largestCache = new Map<number, number>();
  const largestFileOf = (parent: number): number => {
    let v = largestCache.get(parent);
    if (v === undefined) {
      v = -1;
      let top = -1;
      for (const c of (tree.nodes[parent] as TreeNode).children) {
        const cn = tree.nodes[c] as TreeNode;
        if (kindTier(cn.kind) !== 2 || cn.children.length > 0) continue;
        const f = scene.functions[c] ?? 0;
        if (f > top) {
          top = f;
          v = c;
        }
      }
      largestCache.set(parent, v);
    }
    return v;
  };

  setStripMeasure(measure);
  const measureAt = (weight: number, text: string, font: number) =>
    measure(`${weight} ${font}px ${FONT}`, text);
  const stickyTop = env.stickyTop ?? 0;
  const drawKids = (i: number, r: Rect, root: number, tint: Tint, top: number): void => {
    const kids = (tree.nodes[i] as TreeNode).children;
    if (kids.length === 0) return;
    const norm = normInner(scene, geo, i);
    const act = actualInner(scene, geo, i, r, cam.scale);
    for (let k = 0; k < kids.length; k++) {
      const c = kids[k] as number;
      drawCell(c, mapChild(geo, c, norm, act), root, tint, k, top);
    }
  };

  /** The folder glyph in front of a strip's name: a small tab on a body. */
  const folderGlyph = (gx: number, gy: number, colour: string): void => {
    ctx.fillStyle = colour;
    ctx.fillRect(gx, gy, 5, 2);
    ctx.fillRect(gx, gy + 2, 11, 7);
  };

  const drawCell = (i: number, r: Rect, root: number, tint: Tint, sib: number, top: number): void => {
    const { x, y, w: pw, h: ph } = r;
    if (pw < MIN_CELL_PX || ph < MIN_CELL_PX) return;
    if (x > w || y > h || x + pw < 0 || y + ph < 0) return;
    if (scene.skipped[i]) {
      drawKids(i, r, root, tint, top);
      return;
    }
    const node = tree.nodes[i] as TreeNode;
    const container = node.children.length > 0;
    const cls = kindTier(node.kind);
    ctx.globalAlpha = dimmed(i) ? 0.3 : 1;

    if (cls >= 3) {
      ctx.fillStyle = reviewFill(i, kindOf(node.kind), !container);
      ctx.fillRect(x, y, pw, ph);
      if (pw >= 5 && ph >= 5) {
        ctx.strokeStyle = tint.sep;
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, pw - 1, ph - 1);
      }
      if (!container) reachOutline(i, x, y, pw, ph);
      const label = scene.nodes[i]?.label ?? "";
      const fs = Math.min(12, Math.max(10, ph * 0.55));
      const text = fitCellLabel((t) => measure(`500 ${fs}px ${FONT}`, t), label, pw, ph, fs, 3);
      if (text) {
        ctx.font = `500 ${fs}px ${FONT}`;
        ctx.fillStyle = inkOnChange(i, "rgba(255,255,255,0.96)");
        ctx.fillText(text, x + 3, y + (ph - fs) / 2);
        if (drawn && reviewNamed(i)) drawn.named.push(i);
      }
      const marks = scene.nodes[i]?.badges;
      if (marks && pw >= 16 && ph >= 12) {
        drawBadgeMarks(ctx, marks, x + pw - 2, y + Math.min(7, ph / 2), theme.scheme, theme.surface);
        result.badged.push({ id: node.id, badges: marks.filter((b) => m2Spec(b)) });
      }
      return;
    }

    if (scene.mosaic && cls === 2 && !container) {
      // Folders level: files are only a faint mosaic that shows how big and how dense a folder is.
      ctx.globalAlpha = (dimmed(i) ? 0.3 : 1) * MOSAIC_ALPHA;
      ctx.fillStyle = reviewFill(i, tint.file[sib & 1] as string, true);
      ctx.fillRect(x, y, pw, ph);
      if (pw >= 4 && ph >= 4) {
        ctx.strokeStyle = tint.sep;
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, pw - 1, ph - 1);
      }
      ctx.globalAlpha = 1;
      return;
    }
    ctx.fillStyle = reviewFill(i, (cls === 1 ? tint.folder : tint.file)[sib & 1] as string, !container);
    ctx.fillRect(x, y, pw, ph);
    if (pw >= 4 && ph >= 4) {
      ctx.strokeStyle = tint.sep;
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, pw - 1, ph - 1);
    }
    if (!container && cls === 2) reachOutline(i, x, y, pw, ph);

    const head = headPx(scene, geo, i, pw, ph, cam.scale);
    const name = scene.nodes[i]?.label ?? "";
    // Labels stick to the left edge of the canvas while their cell is partly scrolled out of view.
    const vx = Math.max(x, 0);
    const vw = Math.min(x + pw, w) - vx;
    let kidsTop = top;
    let stuckStrip: (() => void) | null = null;
    if (cls === 1) {
      // Folder strip: a solid band with a folder glyph, the name in bold (last path segment, plus any skipped
      // folders below) and the function count when it fits. The strip sticks to the top edge while its folder is
      // partly scrolled out of view; strips of nested folders stack below it.
      if (head > 0) {
        const sy = Math.min(Math.max(y, top), y + ph - head);
        const stuck = sy > y + 0.5;
        if (stuck) kidsTop = sy + head;
        const paintStrip = (): void => {
          ctx.globalAlpha = dimmed(i) ? 0.3 : 1;
          const depth = Math.min(3, Math.max(1, scene.depth[i] as number));
          ctx.fillStyle = reviewFill(i, tint.band[depth - 1] as string, false);
          ctx.fillRect(x + 1, sy + 1, pw - 2, head - 1);
          // `headPx` only reserves a strip when the whole name fits (wrapped, at 10 to 11px), so this layout exists;
          // the name is never cut and the glyph never stands alone.
          const strip = folderStrip(folderTitle(scene, i), fnCount(scene, i), pw, ph);
          if (!strip) return;
          const textW = Math.max(...strip.lines.map((t) => measure(`700 ${strip.fs}px ${FONT}`, t)));
          const off = strip.glyph ? 19 : 5;
          // Scrolled partly out on the left, the label slides along with the visible part, never past its cell.
          const tx = Math.max(x + off, Math.min(vx + off, x + pw - textW - 4));
          result.labels.push({ id: node.id, kind: "folder", cellW: pw, lines: strip.lines });
          const lh = strip.fs * 1.15;
          ctx.font = `700 ${strip.fs}px ${FONT}`;
          ctx.fillStyle = tint.ink;
          const y0 = sy + 1 + (head - 1 - strip.lines.length * lh) / 2;
          strip.lines.forEach((line, k) => {
            ctx.fillText(line, tx, y0 + k * lh + (lh - strip.fs) / 2);
          });
          if (strip.glyph) folderGlyph(tx - 13, sy + 1 + (head - 1 - 9) / 2, tint.ink);
        };
        // A stuck strip is painted after the tiles under it, so they do not cover it.
        if (stuck) stuckStrip = paintStrip;
        else paintStrip();
      }
    } else if (container) {
      // A file that holds function chips: its name in a slim strip, regular weight, no band.
      if (head > 0) {
        const label = fitFileLabel((t, f) => measureAt(400, t, f), name, vw, head, 3);
        if (label) {
          ctx.font = `400 ${label.font}px ${FONT}`;
          ctx.fillStyle = tint.ink;
          ctx.fillText(label.lines[0] as string, vx + 3, y + (head - label.font) / 2);
        }
      }
    } else {
      // A file cell: the whole name at 10 to 11px in regular weight (on two lines when that is what it takes), and
      // a second small line with its function count when the cell has room. A name that does not fit gets no
      // label: zooming in reveals it.
      let label = fitFileLabel((t, f) => measureAt(400, t, f), name, vw, ph, 3);
      // The largest file of its folder, and a changed or affected file of the review, also try a smaller font.
      if (!label && ((node.parent !== -1 && largestFileOf(node.parent) === i) || reviewNamed(i)))
        label = fitLargestFileLabel((t, f) => measureAt(400, t, f), name, vw, ph, 3);
      if (label) {
        if (drawn && reviewNamed(i)) drawn.named.push(i);
        const font = label.font;
        const lh = font * 1.15;
        const lw = Math.max(...label.lines.map((t) => measureAt(400, t, font)));
        result.labels.push({
          id: node.id,
          kind: "file",
          cellW: pw,
          lines: label.lines,
          box: { x: vx + 3, y: y + 2, w: lw, h: label.lines.length * lh },
        });
        ctx.font = `400 ${label.font}px ${FONT}`;
        ctx.fillStyle = inkOnChange(i, tint.ink);
        label.lines.forEach((line, k) => {
          ctx.fillText(line, vx + 3, y + 2 + k * lh);
        });
        const used = 2 + label.lines.length * lh;
        if (pw >= 120 && ph >= 34 && used + 11 <= ph - 1) {
          ctx.font = `400 10px ${FONT}`;
          ctx.fillStyle = tint.sub;
          const hub = rv?.hubLabel?.get(i);
          const fn = `${(scene.functions[i] ?? 0).toLocaleString("en-US")} fn`;
          if (hub && drawn?.hubs) drawn.hubs.push(i);
          ctx.fillText(hub ? `${fn} · ${hub}` : fn, vx + 3, y + used + 1);
        }
      }
    }

    if (container && pw >= 6 && ph >= 6) drawKids(i, r, root, tint, kidsTop);
    (stuckStrip as (() => void) | null)?.();
  };

  // 0. Repo containers, behind the workspace boxes: a faint panel with the repo name on its top edge.
  for (const g of geo.groups ?? []) {
    const gx = g.x * cam.scale + cam.tx;
    const gy = g.y * cam.scale + cam.ty;
    const gw = g.w * cam.scale;
    const gh = g.h * cam.scale;
    if (gx > w || gy > h || gx + gw < 0 || gy + gh < 0) continue;
    result.groups.push({ id: g.id, label: g.label, x: gx, y: gy, w: gw, h: gh });
    ctx.globalAlpha = 1;
    roundRect(ctx, gx, gy, gw, gh, Math.min(16, 16 * cam.scale + 2));
    ctx.fillStyle = hexToRgba(theme.muted, light ? 0.07 : 0.1);
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = hexToRgba(theme.muted, 0.7);
    ctx.stroke();
    const font = Math.min(18, Math.max(12, 14 * cam.scale));
    ctx.font = `600 ${font}px ${FONT}`;
    ctx.fillStyle = theme.text;
    const room = gw - 24;
    let label = g.label;
    while (label.length > 1 && measure(ctx.font, label) > room) label = `${label.slice(0, -2)}…`;
    if (room > 20)
      ctx.fillText(label, gx + 12, gy + Math.max(6, (REPO_GROUP_PAD.top * cam.scale - font) / 2));
  }
  ctx.globalAlpha = 1;

  // 1. Workspace boxes and their treemaps.
  const rootBoxes: Rect[] = [];
  for (const r of scene.roots) {
    const rb = rootRect(geo, r, cam);
    const { x: bx, y: by, w: bw, h: bh } = rb;
    rootBoxes[r] = rb;
    if (bx > w || by > h || bx + bw < 0 || by + bh < 0) continue;
    result.boxes.push({ index: r, x: bx, y: by, w: bw, h: bh });
    const tint = tintOf(r);
    ctx.globalAlpha = dimmed(r) ? 0.3 : 1;
    roundRect(ctx, bx, by, bw, bh, Math.min(12, 12 * cam.scale + 2));
    // A childless box (the Workspaces level) is the marked node itself: a soft wash of its change's color.
    const boxMark = rv && (tree.nodes[r] as TreeNode).children.length === 0 ? rv.change[r] : null;
    ctx.fillStyle = boxMark
      ? mix(rv?.colours[boxMark] ?? tint.box, tint.box, 0.35)
      : reviewFill(r, tint.box, false);
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = hexToRgba(rv && !rv.lit[r] ? fadeColour(tint.colour, theme.surface) : tint.colour, 0.9);
    ctx.stroke();
    if (!isTinyBox(rb)) drawKids(r, rb, r, tint, stickyTop);
  }
  ctx.globalAlpha = 1;

  // Obstacles for labels placed later: every visible box.
  const obstacles: Rect[] = result.boxes.map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h }));
  const placed: Rect[] = [];
  /** Titles beside a box also keep clear of the links; count pills only avoid boxes and each other. */
  let linesToAvoid = false;
  const free = (r: Rect, ignoreBox = -1): boolean => {
    if (r.x < 4 || r.y < 4 || r.x + r.w > w - 4 || r.y + r.h > h - 4) return false;
    for (let k = 0; k < result.boxes.length; k++) {
      const b = result.boxes[k] as { index: number };
      if (b.index === ignoreBox) continue;
      if (overlaps(r, obstacles[k] as Rect, 2)) return false;
    }
    if (placed.some((p) => overlaps(r, p, 2))) return false;
    if (env.reserved?.some((k) => overlaps(r, k, 2))) return false;
    if (linesToAvoid) {
      for (const e of result.edgeHits)
        for (const [px, py] of e.pts)
          if (
            px > r.x - 2 &&
            px < r.x + r.w + 2 &&
            py > r.y - 2 - e.width / 2 &&
            py < r.y + r.h + 2 + e.width / 2
          )
            return false;
    }
    return true;
  };

  // 2. Routed workspace links.
  drawWsEdges(env, result, placed, free, measure, linkInk);
  linesToAvoid = true;

  // 3. Links of the selected cell, then the review layer's lines (changed cells and their callers).
  drawCellLinks(env);
  if (rv && drawn) drawReviewLinks(env, rv, drawn);

  // 4. Hover and selection outlines.
  const outline = (i: number | null, width: number, colour: string) => {
    if (i === null || i >= tree.nodes.length) return; // an index from the previous scene, for one frame
    const { x, y, w: pw, h: ph } = screenRectOf(scene, geo, cam, i);
    ctx.lineWidth = width;
    ctx.strokeStyle = colour;
    ctx.strokeRect(x + width / 2, y + width / 2, Math.max(1, pw - width), Math.max(1, ph - width));
  };
  ctx.globalAlpha = 1;
  if (rv) {
    // Containers that hold a change of their own (a file whose imports changed, a folder at the Folders level) or a
    // caller, and workspace boxes, get an outline in the layer's color; other leaves are filled instead.
    const boxed = (i: number) => {
      const n = tree.nodes[i] as TreeNode;
      return n.children.length > 0 || n.parent === -1;
    };
    rv.change.forEach((ch, i) => {
      if (ch && boxed(i)) outline(i, 3, rv.colours[ch] ?? theme.accent);
    });
    rv.hop.forEach((h, i) => {
      if (h > 0 && !rv.change[i] && boxed(i))
        outline(i, h === 1 ? 2 : 1, rv.colours.affected ?? theme.accent);
    });
  }
  if (env.fresh && env.fresh.length > 0) {
    const colour = theme.fresh ?? "#d97706";
    for (const i of env.fresh) outline(i, 2, colour);
  }
  if (panelHover !== null) outline(panelHover, 3, theme.accent);
  if (env.hovered !== null && env.hovered !== env.selected) outline(env.hovered, 2, theme.text);
  outline(env.selected, 3, theme.accent);
  if (env.rankHover != null) outline(env.rankHover, 3, theme.accent);
  // A folder with no strip of its own (too small, or nested deeper than three levels) shows its name on hover.
  if (env.hovered !== null && env.hovered < tree.nodes.length) {
    const hn = tree.nodes[env.hovered] as TreeNode;
    const hr = screenRectOf(scene, geo, cam, env.hovered);
    if (
      kindTier(hn.kind) === 1 &&
      !scene.skipped[env.hovered] &&
      headPx(scene, geo, env.hovered, hr.w, hr.h, cam.scale) === 0 &&
      hr.w >= 30 &&
      hr.h >= 16
    ) {
      // The whole name, even when it is wider than the folder: a hover label is never cut.
      const text = folderTitle(scene, env.hovered);
      const font = `600 11px ${FONT}`;
      const tw = measure(font, text) + 10;
      const lx = Math.max(2, Math.min(hr.x + 1, w - tw - 2));
      ctx.fillStyle = hexToRgba(theme.surface, 0.95);
      ctx.fillRect(lx, hr.y + 1, tw, 15);
      ctx.strokeStyle = theme.border;
      ctx.lineWidth = 1;
      ctx.strokeRect(lx + 0.5, hr.y + 1.5, tw - 1, 14);
      ctx.font = font;
      ctx.fillStyle = theme.text;
      ctx.fillText(text, lx + 5, hr.y + 3);
    }
  }

  // 4b. Rank markers: numbered circles on the tiles of the largest files (Files level), nudged apart.
  drawRankMarkers(env, result, tintOf);

  // 5. Workspace titles last so nothing covers them; the selected and hovered ones first claim their space.
  const order = [...scene.roots]
    .filter((r) => rootBoxes[r] && result.boxes.some((b) => b.index === r))
    .sort((a, b) => {
      const pa = a === env.selected || a === env.highlightWs ? 1 : 0;
      const pb = b === env.selected || b === env.highlightWs ? 1 : 0;
      return pb - pa || (scene.functions[b] ?? 0) - (scene.functions[a] ?? 0) || a - b;
    });
  for (const r of order) {
    const forced = r === env.selected || r === env.hovered || r === env.highlightWs;
    drawTitle(env, result, r, rootBoxes[r] as Rect, tintOf(r), measure, placed, free, forced);
  }
  if (env.plan) {
    result.plan = drawPlanLayer(
      ctx,
      env.plan,
      (i) => screenRectOf(scene, geo, cam, i),
      theme,
      (i) => scene.nodes[i]?.label ?? "",
      FONT,
    );
  }
  // Team markers sit on top of the titles, in the top-right corner of their boxes.
  drawTeamMarkers(env, result);
  drawCollisionPins(env, result);
  ctx.globalAlpha = 1;
  return result;
}

/**
 * The numbered markers of the ranked files. Each sits on its tile (the middle, or a corner when the tile's name label
 * is there); markers that would overlap are nudged apart, and none is ever dropped.
 */
function drawRankMarkers(
  env: DrawEnv,
  result: DrawResult,
  tintOf: (root: number) => { colour: string },
): void {
  const ranks = env.ranks;
  if (!ranks || ranks.length === 0) return;
  const { ctx, scene, geo, cam, theme, w, h } = env;
  const tree = scene.tree;
  const R = MARKER_R;
  const labelBox = new Map<string, Rect>();
  for (const l of result.labels) if (l.box) labelBox.set(l.id, l.box);
  const hitsLabel = (cx: number, cy: number, b: Rect | undefined): boolean =>
    !!b && cx + R > b.x - 1 && cx - R < b.x + b.w + 1 && cy + R > b.y - 1 && cy - R < b.y + b.h + 1;
  const items = [...ranks]
    .filter((r) => r.index < tree.nodes.length)
    .sort((a, b) => a.rank - b.rank)
    .map((r) => {
      const rect = screenRectOf(scene, geo, cam, r.index);
      const id = (tree.nodes[r.index] as TreeNode).id;
      const box = labelBox.get(id);
      // Candidates: the middle, then the corners away from the name label.
      const cands: [number, number][] = [
        [rect.x + rect.w / 2, rect.y + rect.h / 2],
        [rect.x + rect.w - R - 2, rect.y + rect.h - R - 2],
        [rect.x + rect.w - R - 2, rect.y + R + 2],
        [rect.x + R + 2, rect.y + rect.h - R - 2],
      ];
      const roomy = rect.w >= 2 * R + 4 && rect.h >= 2 * R + 4;
      const pick =
        (roomy ? cands.find(([cx, cy]) => !hitsLabel(cx, cy, box)) : undefined) ??
        (cands[0] as [number, number]);
      return { ...r, id, x: pick[0], y: pick[1] };
    });
  const reserved = env.reserved ?? [];
  const placed = decollideMarkers(items, R, 2, (x, y) => {
    if (x < R + 2 || y < R + 2 || x > w - R - 2 || y > h - R - 2) return true;
    return reserved.some((k) => x + R > k.x && x - R < k.x + k.w && y + R > k.y && y - R < k.y + k.h);
  });
  const light = theme.scheme === "light";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  placed.forEach((p, k) => {
    const it = items[k] as (typeof items)[number];
    const hot = env.rankHover === it.index;
    const dim = env.panelHover != null && (tree.nodes[it.index] as TreeNode).root !== env.panelHover;
    const colour = tintOf((tree.nodes[it.index] as TreeNode).root).colour;
    const r = hot ? R + 2 : R;
    ctx.globalAlpha = dim ? 0.35 : 1;
    // Halo in the canvas color keeps the circle apart from the tiles under it.
    ctx.beginPath();
    ctx.arc(p.x, p.y, r + 2.5, 0, Math.PI * 2);
    ctx.fillStyle = hexToRgba(light ? "#ffffff" : "#0b0e13", 0.92);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = light ? "#12161d" : "#f5f7fa";
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = hot ? theme.accent : colour;
    ctx.stroke();
    ctx.font = `700 ${it.rank > 9 ? 10 : 11}px ${FONT}`;
    ctx.fillStyle = light ? "#ffffff" : "#10141a";
    ctx.fillText(String(it.rank), p.x, p.y + 0.5);
    result.markers.push({ rank: it.rank, index: it.index, id: it.id, x: p.x, y: p.y, r: R });
  });
  ctx.globalAlpha = 1;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
}

const TEAM_PILL_H = 22;
const TEAM_DOT = 16;

/**
 * Team layer markers: a pill on the top-right corner of each workspace box that holds a changed node, with up to
 * three owners' initials and the number of open change sets touching the area. Boxes too small for a pill get none.
 */
function drawTeamMarkers(env: DrawEnv, result: DrawResult): void {
  const team = env.team;
  if (!team || team.markers.length === 0) return;
  const { ctx, theme } = env;
  const light = theme.scheme === "light";
  const boxes = new Map(result.boxes.map((b) => [b.index, b]));
  ctx.textBaseline = "middle";
  team.markers.forEach((m) => {
    const box = boxes.get(m.index);
    if (!box || box.w < 56 || box.h < TEAM_PILL_H + 12) return;
    const p = Math.max(0, Math.min(1, team.progress(m.index)));
    if (p <= 0) return;
    const shown = m.owners.slice(0, 3);
    const label = String(m.count);
    ctx.font = `700 12px ${FONT}`;
    const textW = ctx.measureText(label).width;
    const avatarsW = TEAM_DOT + (shown.length - 1) * (TEAM_DOT - 5);
    const w = 3 + avatarsW + 5 + textW + 8;
    const h = TEAM_PILL_H;
    const right = box.x + box.w - 8;
    const x = right - w;
    const y = box.y + 8;
    const scale = 0.8 + 0.2 * p;
    ctx.save();
    ctx.globalAlpha = p;
    // Scales from its right edge, like the panel's markers.
    ctx.translate(right, y + h / 2);
    ctx.scale(scale, scale);
    ctx.translate(-right, -(y + h / 2));
    roundRect(ctx, x, y, w, h, h / 2);
    ctx.fillStyle = theme.surface;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = theme.border;
    ctx.stroke();
    shown.forEach((owner, i) => {
      const cx = x + 3 + TEAM_DOT / 2 + i * (TEAM_DOT - 5);
      const cy = y + h / 2;
      ctx.beginPath();
      ctx.arc(cx, cy, TEAM_DOT / 2 + 1.5, 0, Math.PI * 2);
      ctx.fillStyle = theme.surface;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx, cy, TEAM_DOT / 2, 0, Math.PI * 2);
      const chip = m.chips[i];
      ctx.fillStyle = chip?.bg ?? hexToRgba(theme.accent, light ? 0.16 : 0.28);
      ctx.fill();
      ctx.font = `700 9.5px ${FONT}`;
      ctx.textAlign = "center";
      ctx.fillStyle = chip?.ink ?? (light ? theme.accent : theme.text);
      ctx.fillText(owner.slice(0, 1).toUpperCase(), cx, cy + 0.5);
    });
    ctx.font = `700 12px ${FONT}`;
    ctx.textAlign = "left";
    ctx.fillStyle = theme.text;
    ctx.fillText(label, x + 3 + avatarsW + 5, y + h / 2 + 0.5);
    ctx.restore();
    result.teamMarkers.push({ index: m.index, count: m.count, owners: m.owners, x, y, w, h });
  });
  ctx.globalAlpha = 1;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
}

const PIN_H = 22;

/**
 * Collision pins: a warning icon and the number of collisions on the tile that is the first changed tile of one side of
 * them, at the tile's top-right corner (else another corner, else the middle, when the corner is taken by a Team marker
 * or another pin). The tier shows in the pin's fill and border (a solid, a lighter and a dashed border) and in the panel's
 * badges, which name it in words. A pin appears with a fade and scale and pulses once when its change set is picked.
 */
function drawCollisionPins(env: DrawEnv, result: DrawResult): void {
  const pins = env.pins;
  if (!pins || pins.pins.length === 0) return;
  const { ctx, scene, geo, cam, theme, w, h } = env;
  // The review's own colors, read from the theme's CSS variables (`--rv-affected`, `--rv-signature`).
  const ink = { tier: theme.affected ?? "#8b5cf6", icon: theme.signature ?? "#c2255c" };
  const taken: Rect[] = result.teamMarkers.map((m) => ({ x: m.x, y: m.y, w: m.w, h: m.h }));
  const icon =
    typeof Path2D === "undefined"
      ? []
      : Alert02Icon.map(([, attrs]) => new Path2D(String((attrs as { d?: string }).d ?? "")));
  ctx.font = `700 12px ${FONT}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  for (const pin of pins.pins) {
    if (pin.index >= scene.tree.nodes.length) continue;
    const p = Math.max(0, Math.min(1, pins.progress(pin.index)));
    if (p <= 0) continue;
    const rect = screenRectOf(scene, geo, cam, pin.index);
    if (rect.x > w || rect.y > h || rect.x + rect.w < 0 || rect.y + rect.h < 0) continue;
    const label = String(pin.count);
    const textW = ctx.measureText(label).width;
    const pw = 6 + 12 + 4 + textW + 8;
    const corners: [number, number][] = [
      [rect.x + rect.w - 8 - pw, rect.y + 8],
      [rect.x + 8, rect.y + 8],
      [rect.x + rect.w - 8 - pw, rect.y + rect.h - 8 - PIN_H],
      [rect.x + 8, rect.y + rect.h - 8 - PIN_H],
    ];
    const roomy = rect.w >= pw + 16 && rect.h >= PIN_H + 16;
    const free = (x: number, y: number) => !taken.some((t) => overlaps({ x, y, w: pw, h: PIN_H }, t, 2));
    // The corners of a roomy tile, then its middle (a tile too small for a corner only has its middle). With no free
    // spot the pin is left out: the panel's badges still say it.
    const middle: [number, number] = [rect.x + rect.w / 2 - pw / 2, rect.y + rect.h / 2 - PIN_H / 2];
    const spot = (roomy ? [...corners, middle] : [middle]).find(([x, y]) => free(x, y));
    if (spot === undefined) continue;
    const [x, y] = spot;
    taken.push({ x, y, w: pw, h: PIN_H });
    const scale = (0.8 + 0.2 * p) * pins.pulse(pin.index);
    ctx.save();
    ctx.globalAlpha = p;
    ctx.translate(x + pw / 2, y + PIN_H / 2);
    ctx.scale(scale, scale);
    ctx.translate(-(x + pw / 2), -(y + PIN_H / 2));
    roundRect(ctx, x, y, pw, PIN_H, PIN_H / 2);
    ctx.fillStyle =
      pin.tier === "direct"
        ? mix(ink.tier, theme.surface, 0.22)
        : pin.tier === "potential"
          ? mix(ink.tier, theme.surface, 0.1)
          : theme.surface;
    ctx.fill();
    ctx.lineWidth = pin.tier === "direct" ? 1.5 : 1;
    ctx.strokeStyle = pin.tier === "potential" ? mix(ink.tier, theme.surface, 0.55) : ink.tier;
    ctx.setLineDash(pin.tier === "reachable" ? [3, 2] : []);
    ctx.stroke();
    ctx.setLineDash([]);
    // The warning icon of the Hugeicons free set, drawn from its own path data (24 x 24, stroked).
    ctx.save();
    ctx.translate(x + 6, y + (PIN_H - 12) / 2);
    ctx.scale(12 / 24, 12 / 24);
    ctx.strokeStyle = ink.icon;
    ctx.lineWidth = 2.2;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const path of icon) ctx.stroke(path);
    ctx.restore();
    ctx.fillStyle = theme.text;
    ctx.fillText(label, x + 6 + 12 + 4, y + PIN_H / 2 + 0.5);
    ctx.restore();
    result.pins.push({ ...pin, x, y, w: pw, h: PIN_H });
  }
  ctx.globalAlpha = 1;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
}

function drawTitle(
  env: DrawEnv,
  result: DrawResult,
  i: number,
  box: Rect,
  tint: Tint,
  measure: (font: string, text: string) => number,
  placed: Rect[],
  free: (r: Rect, ignoreBox?: number) => boolean,
  _forced: boolean,
): void {
  const { ctx, scene, theme, cam, geo } = env;
  const realName = nodeTitle(scene, i);
  const baseSub = subtitleParts(scene, i);
  const isRepoRoot = isRootWorkspaceId(scene.nodes[i]?.id ?? "");
  // The title block is at most `WS_HEAD_MAX` px tall whatever the zoom: it fills the header the cells leave free,
  // or the whole box when there is nothing inside to leave room for.
  // A tiny box (no tiles drawn) keeps its title and counts and uses the whole box for them.
  const tiny = isTinyBox(box);
  const head = tiny ? 0 : headPx(scene, geo, i, box.w, box.h, cam.scale);
  const leaf = (scene.tree.nodes[i] as TreeNode).children.length === 0 || tiny;
  const availH = (head > 0 ? head : leaf ? Math.min(box.h - 4, WS_HEAD_MAX + 16) : 0) - 7;
  // "Color by": the value badge sits in the top-right corner.
  const availW = box.w - 20 - (env.health?.reserve.get(scene.nodes[i]?.id ?? "") ?? 0);
  ctx.globalAlpha = 1;

  /** The name on at most `maxLines` lines of `availW`; the last line ends in an ellipsis when the name is longer. */
  const nameLinesFor = (fontStr: string, name: string, maxLines: number): string[] => {
    const m = (t: string) => measure(fontStr, t);
    const lines = wrapText(m, name, availW);
    if (lines.length <= maxLines) return lines;
    const kept = lines.slice(0, maxLines);
    let last = `${(kept[maxLines - 1] as string).replace(/[-_/. ]+$/, "")}…`;
    while (last.length > 2 && m(last) > availW) last = `${last.slice(0, -2)}…`;
    kept[maxLines - 1] = last;
    return kept;
  };
  const layout = (name: string, nameFont: number, parts: string[], maxNameLines: number) => {
    const subFont = Math.min(12, Math.max(10, Math.round(nameFont * 0.7)));
    const nameFontStr = `700 ${nameFont}px ${FONT}`;
    const subFontStr = `500 ${subFont}px ${FONT}`;
    const nameLines = nameLinesFor(nameFontStr, name, maxNameLines);
    // Sub line: as many " · " parts per line as fit.
    const subLines: string[] = [];
    let cur = "";
    for (const part of parts) {
      const next = cur ? `${cur} · ${part}` : part;
      if (cur && measure(subFontStr, next) > availW) {
        subLines.push(cur);
        cur = part;
      } else cur = next;
    }
    if (cur) subLines.push(cur);
    const height =
      nameLines.length * nameFont * 1.2 + (subLines.length > 0 ? 3 + subLines.length * subFont * 1.25 : 0);
    const wide = subLines.some((t) => measure(subFontStr, t) > availW);
    const truncated = nameLines.length === maxNameLines && nameLines.some((t) => t.endsWith("…"));
    return { nameFont, subFont, nameFontStr, subFontStr, nameLines, subLines, height, wide, truncated };
  };

  /** Tries the title inside the box: full detail line first, shorter ones next, then smaller type, then no detail. */
  const fitInside = (name: string, sub: string[], allowEllipsis: boolean) => {
    if (availH <= 0) return null;
    const short = sub.map((p) => p.replace(/ functions?$/, " fn"));
    // The type ("app", "package", "(repo root)") goes first when space is short, except for the repo root, whose
    // type is what tells it apart.
    const noKind = short.length > 2 && !isRepoRoot ? short.slice(1) : short;
    // [detail parts, smallest name font, most name lines]
    const tries: [string[], number, number][] = [
      [sub, 12, 9],
      [short, 11, 9],
      [noKind, 11, 9],
      [noKind, 10, 2], // two lines at 10px
      [[], 10, 2], // name only
    ];
    for (const [parts, floor, lines] of tries) {
      for (let f = 18; f >= floor; f--) {
        const l = layout(name, f, parts, lines);
        if (l.truncated && !allowEllipsis) continue;
        if (l.height <= availH && !l.wide && l.nameLines.every((t) => measure(l.nameFontStr, t) <= availW))
          return l;
      }
    }
    return null;
  };

  // 1. The name as is; 2. for the repo root: "(repo root)" with the name moved to the detail line;
  // 3. the name cut to two lines.
  let name = realName;
  let chosen = fitInside(name, baseSub, false);
  if (!chosen && isRepoRoot) {
    name = "(repo root)";
    chosen = fitInside(name, baseSub.slice(1), true);
  }
  if (!chosen) {
    name = realName;
    chosen = fitInside(name, baseSub, true);
  }
  if (chosen) {
    result.titles.set(i, "inside");
    result.titleTexts.set(i, chosen.nameLines.join(" "));
    let y = box.y + 5;
    ctx.fillStyle = tint.ink;
    ctx.font = chosen.nameFontStr;
    for (const line of chosen.nameLines) {
      ctx.fillText(line, box.x + 10, y);
      y += chosen.nameFont * 1.2;
    }
    if (chosen.subLines.length > 0) y += 3;
    ctx.font = chosen.subFontStr;
    ctx.fillStyle = tint.sub;
    for (const line of chosen.subLines) {
      ctx.fillText(line, box.x + 10, y);
      y += chosen.subFont * 1.25;
    }
    return;
  }

  // Too small for its title: beside the box if there is free space. A box never goes without a name: when no
  // spot is free the title goes on the box itself, over its cells, on a halo.
  const font = `700 ${MIN_TITLE_PX + 1}px ${FONT}`;
  const fn = (scene.functions[i] ?? 0).toLocaleString("en-US");
  const fullText = `${isRepoRoot ? `(repo root) ${realName}` : realName} · ${fn} fn`;
  const rootText = `(repo root) · ${fn} fn`;
  const maxTextW = Math.max(120, Math.min(300, env.w - 16));
  let text = fullText;
  if (measure(font, text) > maxTextW && isRepoRoot) text = rootText;
  while (measure(font, text) > maxTextW && text.length > 6) text = `${text.slice(0, -4)}…`;
  const tw = measure(font, text);
  const bw = tw + 8;
  const candidates: Rect[] = [
    { x: box.x, y: box.y - 20, w: bw, h: 18 },
    { x: box.x + box.w - bw, y: box.y - 20, w: bw, h: 18 },
    { x: box.x, y: box.y + box.h + 3, w: bw, h: 18 },
    { x: box.x + box.w - bw, y: box.y + box.h + 3, w: bw, h: 18 },
    { x: box.x + box.w + 4, y: box.y, w: bw, h: 18 },
    { x: box.x - bw - 4, y: box.y, w: bw, h: 18 },
    { x: box.x + box.w + 4, y: box.y + box.h - 18, w: bw, h: 18 },
    { x: box.x - bw - 4, y: box.y + box.h - 18, w: bw, h: 18 },
  ];
  const spot = candidates.find((r) => free(r, i));
  result.titles.set(i, spot ? "beside" : "inside");
  result.titleTexts.set(i, text);
  const at = spot ?? { x: box.x + 2, y: box.y + 2, w: bw, h: 18 };
  placed.push(at);
  const halo = hexToRgba(theme.scheme === "light" ? "#ffffff" : theme.surface, 0.9);
  ctx.font = font;
  ctx.lineJoin = "round";
  ctx.lineWidth = 4;
  ctx.strokeStyle = halo;
  ctx.strokeText(text, at.x + 4, at.y + 2);
  ctx.fillStyle = tint.ink;
  ctx.fillText(text, at.x + 4, at.y + 2);
}

/** Distance from a segment to a rectangle (0 when they touch or cross). */
export function segmentRectDistance(a: Pt, b: Pt, r: Rect): number {
  // Runs for every candidate pill spot against every routed line, many times a frame (#135): no allocations.
  const ax = a[0];
  const ay = a[1];
  const bx = b[0];
  const by = b[1];
  const x0 = r.x;
  const y0 = r.y;
  const x1 = r.x + r.w;
  const y1 = r.y + r.h;
  // Clip the segment to the rectangle (Liang-Barsky): any overlap means distance 0.
  const dx = bx - ax;
  const dy = by - ay;
  if (clipsInto(dx, dy, ax, ay, x0, y0, x1, y1)) return 0;
  // Otherwise the closest points are an end of the segment or a corner of the rectangle.
  let best = Math.min(
    Math.hypot(Math.max(x0 - ax, 0, ax - x1), Math.max(y0 - ay, 0, ay - y1)),
    Math.hypot(Math.max(x0 - bx, 0, bx - x1), Math.max(y0 - by, 0, by - y1)),
  );
  const len2 = dx * dx + dy * dy;
  best = Math.min(best, cornerDistance(x0, y0, ax, ay, dx, dy, len2));
  best = Math.min(best, cornerDistance(x1, y0, ax, ay, dx, dy, len2));
  best = Math.min(best, cornerDistance(x0, y1, ax, ay, dx, dy, len2));
  best = Math.min(best, cornerDistance(x1, y1, ax, ay, dx, dy, len2));
  return best;
}

/** Liang-Barsky: whether the segment from (ax, ay) along (dx, dy) touches the rectangle. */
function clipsInto(
  dx: number,
  dy: number,
  ax: number,
  ay: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): boolean {
  let t0 = 0;
  let t1 = 1;
  // The four edges as (p, q): left, right, top, bottom.
  for (let k = 0; k < 4; k++) {
    const p = k === 0 ? -dx : k === 1 ? dx : k === 2 ? -dy : dy;
    const q = k === 0 ? ax - x0 : k === 1 ? x1 - ax : k === 2 ? ay - y0 : y1 - ay;
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const t = q / p;
      if (p < 0) t0 = Math.max(t0, t);
      else t1 = Math.min(t1, t);
    }
  }
  return t0 <= t1;
}

/** Distance from the corner (cx, cy) to the segment from (ax, ay) along (dx, dy). */
function cornerDistance(
  cx: number,
  cy: number,
  ax: number,
  ay: number,
  dx: number,
  dy: number,
  len2: number,
): number {
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / len2));
  return Math.hypot(cx - (ax + t * dx), cy - (ay + t * dy));
}

/**
 * The bounding box of a routed line, so a pill spot far from the whole line skips its segments. Skipping is exact:
 * a segment's distance to a rectangle is at least the gap between the line's box and the rectangle.
 */
interface RouteBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function routeBox(route: Pt[]): RouteBox {
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = Number.NEGATIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  for (const p of route) {
    if (p[0] < x0) x0 = p[0];
    if (p[0] > x1) x1 = p[0];
    if (p[1] < y0) y0 = p[1];
    if (p[1] > y1) y1 = p[1];
  }
  return { x0, y0, x1, y1 };
}

/** Whether the box lies farther than `reach` from the rectangle on one axis (then no segment in it is nearer). */
function farFrom(b: RouteBox, rect: Rect, reach: number): boolean {
  return (
    b.x1 < rect.x - reach ||
    b.x0 > rect.x + rect.w + reach ||
    b.y1 < rect.y - reach ||
    b.y0 > rect.y + rect.h + reach
  );
}

/** The link ink of one workspace: the line color (3:1 on the canvas) and the pill text color (4.5:1 on the pill). */
interface LinkInk {
  line: string;
  text: string;
}

function drawWsEdges(
  env: DrawEnv,
  result: DrawResult,
  placed: Rect[],
  free: (r: Rect, ignoreBox?: number) => boolean,
  measure: (font: string, text: string) => number,
  inkOf: (root: number) => LinkInk,
): void {
  const { ctx, scene, geo, theme, cam } = env;
  const tree = scene.tree;
  // A link is drawn while any part of its route is on screen, even when one or both of its boxes are not: culling by
  // the boxes made links vanish and come back while panning and zooming.
  const onScreen = (e: { src: number; dst: number }): boolean => {
    const raw = geo.routes[`${(tree.nodes[e.src] as TreeNode).id}>${(tree.nodes[e.dst] as TreeNode).id}`];
    const pts =
      raw && raw.length >= 2
        ? raw
        : [rectOf(geo, e.src), rectOf(geo, e.dst)].flatMap((r) => [
            [r.x, r.y],
            [r.x + r.w, r.y + r.h],
          ]);
    let x0 = Number.POSITIVE_INFINITY;
    let y0 = Number.POSITIVE_INFINITY;
    let x1 = Number.NEGATIVE_INFINITY;
    let y1 = Number.NEGATIVE_INFINITY;
    for (const p of pts) {
      const x = (p[0] as number) * cam.scale + cam.tx;
      const y = (p[1] as number) * cam.scale + cam.ty;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    const pad = 24; // arrowheads and pills reach a little past the route
    return x1 >= -pad && y1 >= -pad && x0 <= env.w + pad && y0 <= env.h + pad;
  };
  const shown = scene.wsEdges.filter((e) => (!e.declaredOnly || env.showDeclared) && onScreen(e));
  if (shown.length === 0) return;
  const hl = env.highlightWs;
  const real = shown.filter((e) => !e.declaredOnly).sort((a, b) => a.weight - b.weight);
  // Bottom third of the real links by weight: thinner and smaller pills, but the same hue and never faint.
  const faintBelow = real.length >= 3 ? (real[Math.floor(real.length / 3)] as { weight: number }).weight : 0;
  const top = new Set(
    [...real]
      .sort((a, b) => b.weight - a.weight || a.src - b.src || a.dst - b.dst)
      .slice(0, 8)
      .map((e) => `${e.src}>${e.dst}`),
  );

  const ordered = [...shown].sort((a, b) => {
    const ia = hl !== null && (a.src === hl || a.dst === hl) ? 1 : 0;
    const ib = hl !== null && (b.src === hl || b.dst === hl) ? 1 : 0;
    return ia - ib || a.weight - b.weight;
  });
  interface PillSpec {
    key: string;
    src: number;
    pts: Pt[];
    lines: string[];
    two: string[];
    short: string;
    /** Low-weight link: the same style, a little smaller. */
    minor: boolean;
    dim: boolean;
  }
  const pills: PillSpec[] = [];
  // A diagram with few arrows numbers every one of them; a busy one numbers the heaviest only.
  const everyArrow = shown.length <= MAX_NUMBERED_ARROWS;
  const halo = hexToRgba(theme.surface, 0.9);

  for (const e of ordered) {
    const a = tree.nodes[e.src] as TreeNode;
    const b = tree.nodes[e.dst] as TreeNode;
    const key = `${a.id}>${b.id}`;
    const raw = geo.routes[key];
    let pts: Pt[];
    if (raw && raw.length >= 2)
      pts = raw.map((p): Pt => [p[0] * cam.scale + cam.tx, p[1] * cam.scale + cam.ty]);
    else {
      const ra = rectOf(geo, e.src);
      const rb = rectOf(geo, e.dst);
      pts = [
        [(ra.x + ra.w) * cam.scale + cam.tx, (ra.y + ra.h / 2) * cam.scale + cam.ty],
        [rb.x * cam.scale + cam.tx, (rb.y + rb.h / 2) * cam.scale + cam.ty],
      ];
    }
    const incident = hl !== null && (e.src === hl || e.dst === hl);
    const hovered = env.hoverEdge === key;
    const minor = !e.declaredOnly && e.weight <= faintBelow && real.length >= 3;
    let width = e.declaredOnly ? 1.25 : edgeWidth(e.weight);
    if (minor) width = Math.max(1.25, Math.min(width, 1.6));
    if (incident || hovered) width = Math.max(width, 2) + (hovered ? 1.5 : 0);
    const dim = hl !== null && !incident;
    const selectedCell = env.selected !== null && env.selected !== hl; // a cell is selected: ws links recede
    // Every link keeps its hue; low-weight and declared-only ones are never fainter than 55%.
    let alpha = e.declaredOnly ? 0.6 : minor ? 0.65 : 0.9;
    if (incident || hovered) alpha = 1;
    if (dim) alpha = 0.07;
    else if (selectedCell && env.bright) alpha = Math.min(alpha, 0.14);
    else if (env.review && !hovered) alpha = Math.min(alpha, 0.16); // the review's own lines lead
    const ink = inkOf(e.src);

    const last = pts[pts.length - 1] as Pt;
    let prev = pts[pts.length - 2] as Pt;
    for (let k = pts.length - 2; k >= 0; k--) {
      prev = pts[k] as Pt;
      if (Math.hypot(last[0] - prev[0], last[1] - prev[1]) > 0.5) break;
    }
    const ang = Math.atan2(last[1] - prev[1], last[0] - prev[0]);
    // At least 11px so it reads, at most 15px so neighboring ports (12px apart) keep their own heads. The tip
    // touches the edge of the target box.
    const head = Math.min(15, Math.max(11, width * 1.3 + 8));
    const shaft = pts.slice(0, -1);
    const back = Math.min(head * 0.8, Math.hypot(last[0] - prev[0], last[1] - prev[1]) * 0.9);
    shaft.push([last[0] - Math.cos(ang) * back, last[1] - Math.sin(ang) * back]);
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = ink.line;
    ctx.fillStyle = ink.line;
    ctx.lineWidth = width;
    ctx.lineCap = "butt";
    ctx.lineJoin = "round";
    if (e.declaredOnly || e.crossRepo) ctx.setLineDash([5, 4]);
    strokeRounded(ctx, shaft, 14);
    ctx.setLineDash([]);
    // The arrowhead, with a hairline of the canvas color so neighboring heads and the box edge stay apart.
    ctx.strokeStyle = halo;
    ctx.lineWidth = 0.75;
    arrowHead(ctx, last[0], last[1], ang, head, true);
    // The start: a filled dot on the source box's edge.
    const first = pts[0] as Pt;
    const dot = Math.max(3.5, Math.min(6, width / 2 + 1.5));
    ctx.beginPath();
    ctx.arc(first[0], first[1], dot, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.globalAlpha = 1;

    result.edgeHits.push({
      key,
      src: e.src,
      dst: e.dst,
      weight: e.weight,
      noun: e.declaredOnly ? "declared dependency" : edgeNoun(e.kind, false),
      declared: e.declared,
      declaredOnly: e.declaredOnly,
      crossRepo: e.crossRepo,
      pts: densify(pts, 12),
      route: pts,
      width,
      colour: ink.line,
      alpha,
      head,
    });
    if (hl !== null ? incident : everyArrow || top.has(`${e.src}>${e.dst}`)) {
      const A = nodeTitle(scene, e.src);
      const B = nodeTitle(scene, e.dst);
      const count = e.declaredOnly
        ? "declared"
        : `${e.weight.toLocaleString("en-US")} ${e.weight === 1 ? "import" : "imports"}`;
      pills.push({
        key,
        src: e.src,
        pts,
        lines: [`${A} → ${B}: ${count}`],
        // Narrow channel: the same words on two lines.
        two: [`${A} → ${B}`, count],
        short: e.declaredOnly ? "declared" : e.weight.toLocaleString("en-US"),
        minor: !incident && minor,
        dim: dim || (selectedCell && env.bright !== null),
      });
    }
  }

  // Count pills, heaviest first. A pill sits ON its own route, on a straight stretch, preferably the first long one
  // after the source (so the number is next to where the line starts), and only where nothing else is: no box, title,
  // pill or key, and (when there is room) no other line within 14px. When no such spot exists the search runs on
  // along the whole route, with less and less clearance from other lines, before it settles for overlapping one.
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  const wide = hl !== null;
  // Every line is drawn by now: their boxes are fixed for the pill search below.
  const hitBoxes = result.edgeHits.map((e) => routeBox(e.route));
  const clearOf = (rect: Rect, own: string, gap: number): boolean => {
    for (let k = 0; k < result.edgeHits.length; k++) {
      const other = result.edgeHits[k] as EdgeHit;
      if (other.key === own) continue;
      if (farFrom(hitBoxes[k] as RouteBox, rect, gap + other.width / 2)) continue;
      for (let s = 1; s < other.route.length; s++) {
        const a = other.route[s - 1] as Pt;
        const b = other.route[s] as Pt;
        const reach = gap + other.width / 2;
        if (
          Math.max(a[0], b[0]) < rect.x - reach ||
          Math.min(a[0], b[0]) > rect.x + rect.w + reach ||
          Math.max(a[1], b[1]) < rect.y - reach ||
          Math.min(a[1], b[1]) > rect.y + rect.h + reach
        )
          continue;
        if (segmentRectDistance(a, b, rect) < gap + other.width / 2) return false;
      }
    }
    return true;
  };
  for (const p of pills.reverse()) {
    const fontPx = p.minor ? PILL_MINOR_PX : PILL_PX;
    const pillFont = `700 ${fontPx}px ${FONT}`;
    const ink = inkOf(p.src);
    // One line with both names and the count, else two lines, else just the count.
    const variants = wide ? [p.lines, p.two, [p.short]] : [[p.short]];
    const sizes = variants.map((lines) => {
      const tw = Math.max(...lines.map((t) => measure(pillFont, t)));
      const lh = fontPx + 3;
      return { lines, lh, pw: tw + (p.minor ? 8 : 12), ph: lines.length * lh + (p.minor ? 3 : 5) };
    });
    const segs: { a: Pt; b: Pt; len: number; first: boolean; last: boolean }[] = [];
    for (let s = 1; s < p.pts.length; s++) {
      const a = p.pts[s - 1] as Pt;
      const b = p.pts[s] as Pt;
      segs.push({
        a,
        b,
        len: Math.hypot(b[0] - a[0], b[1] - a[1]),
        first: s === 1,
        last: s === p.pts.length - 1,
      });
    }
    let found: { rect: Rect; size: (typeof sizes)[number]; c: Pt } | null = null;
    // [clearance from other lines (-1: none), room kept before the arrowhead, room kept at bends, room after the
    // source]. The first rows are the clean spots; the later ones squeeze nearer the ends of short links.
    const tiers: [number, number, number, number][] = [
      [7, 30, 12, 8],
      [3, 30, 12, 8],
      [3, 20, 4, 4],
      [0.5, 30, 12, 8],
      [0.5, 20, 4, 4],
      [-1, 30, 12, 8],
      [-1, 14, 4, 4],
    ];
    const at = (seg: (typeof segs)[number], d: number, size: (typeof sizes)[number]) => {
      const t = d / seg.len;
      const c: Pt = [seg.a[0] + (seg.b[0] - seg.a[0]) * t, seg.a[1] + (seg.b[1] - seg.a[1]) * t];
      return { c, rect: { x: c[0] - size.pw / 2, y: c[1] - size.ph / 2, w: size.pw, h: size.ph } as Rect };
    };
    /** How much other line the pill would cover: the sum of the widths of the lines that touch it. */
    const covered = (rect: Rect): number => {
      let sum = 0;
      for (let k = 0; k < result.edgeHits.length; k++) {
        const other = result.edgeHits[k] as EdgeHit;
        if (other.key === p.key) continue;
        const reach = other.width / 2;
        if (farFrom(hitBoxes[k] as RouteBox, rect, reach)) continue;
        for (let s = 1; s < other.route.length; s++) {
          const a = other.route[s - 1] as Pt;
          const b = other.route[s] as Pt;
          if (
            Math.max(a[0], b[0]) < rect.x - reach ||
            Math.min(a[0], b[0]) > rect.x + rect.w + reach ||
            Math.max(a[1], b[1]) < rect.y - reach ||
            Math.min(a[1], b[1]) > rect.y + rect.h + reach
          )
            continue;
          if (segmentRectDistance(a, b, rect) < reach) {
            sum += other.width;
            break;
          }
        }
      }
      return sum;
    };
    for (const [gap, endRoom, bendRoom, startRoom] of tiers) {
      let leastCover = Number.POSITIVE_INFINITY;
      for (const size of sizes) {
        for (const seg of segs) {
          const horizontal = seg.a[1] === seg.b[1];
          const along = horizontal ? size.pw : size.ph;
          const lo = (seg.first ? startRoom : bendRoom) + along / 2;
          const hi = seg.len - (seg.last ? endRoom : bendRoom) - along / 2;
          if (hi < lo || seg.len < 1) continue;
          for (let d = lo; d <= hi + 0.01; d += 5) {
            const { c, rect } = at(seg, d, size);
            if (!free(rect)) continue;
            if (gap >= 0) {
              if (!clearOf(rect, p.key, gap)) continue;
              found = { rect, size, c };
              break;
            }
            // Nothing is clean: cover as little of the other lines as possible, earliest on the route first.
            const cover = covered(rect);
            if (cover < leastCover) {
              leastCover = cover;
              found = { rect, size, c };
            }
          }
          if (found && gap >= 0) break;
        }
        if (found && gap >= 0) break;
      }
      if (found) break;
    }
    if (!found) {
      // A very short link: the number goes on the middle of its longest stretch, over whatever is there.
      const seg = segs.reduce((m, s) => (s.len > m.len ? s : m), segs[0] as (typeof segs)[number]);
      const size = sizes[sizes.length - 1] as (typeof sizes)[number];
      found = { ...at(seg, seg.len / 2, size), size };
    }
    const { rect, size, c } = found;
    placed.push(rect);
    ctx.globalAlpha = p.dim ? 0.3 : 1;
    roundRect(ctx, rect.x, rect.y, rect.w, rect.h, Math.min(rect.h / 2, 11));
    ctx.fillStyle = theme.surface;
    ctx.fill();
    ctx.lineWidth = p.minor ? 1.25 : 1.75;
    ctx.strokeStyle = ink.line;
    ctx.stroke();
    ctx.font = pillFont;
    ctx.fillStyle = ink.text;
    result.pills.push({
      key: p.key,
      count: p.short,
      text: size.lines.join(" | "),
      x: rect.x,
      y: rect.y,
      w: rect.w,
      h: rect.h,
    });
    size.lines.forEach((text, k) => {
      ctx.fillText(text, c[0], rect.y + (p.minor ? 1.5 : 2.5) + (k + 0.5) * size.lh + 0.5);
    });
    ctx.globalAlpha = 1;
  }
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
}

function drawCellLinks(env: DrawEnv): void {
  const { ctx, geo, cam, theme } = env;
  if (env.links.length === 0) return;
  const centre = (i: number): Pt => {
    const r = rectOf(geo, i);
    return [(r.x + r.w / 2) * cam.scale + cam.tx, (r.y + r.h / 2) * cam.scale + cam.ty];
  };
  const maxW = Math.max(...env.links.map((l) => l.weight), 1);
  ctx.lineCap = "round";
  for (const l of env.links) {
    const a = centre(l.src);
    const b = centre(l.dst);
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 6) continue;
    const bow = Math.min(90, len * 0.22);
    const cx = (a[0] + b[0]) / 2 - (dy / len) * bow;
    const cy = (a[1] + b[1]) / 2 + (dx / len) * bow;
    ctx.globalAlpha = 0.85;
    ctx.strokeStyle = theme.accent;
    ctx.fillStyle = theme.accent;
    ctx.lineWidth = 1 + 1.2 * Math.sqrt(l.weight / maxW);
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.quadraticCurveTo(cx, cy, b[0], b[1]);
    ctx.stroke();
    const ang = Math.atan2(b[1] - cy, b[0] - cx);
    arrowHead(ctx, b[0], b[1], ang, 8);
    // Dots at the source so the direction reads at both ends.
    ctx.beginPath();
    ctx.arc(a[0], a[1], 2.2, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  ctx.lineCap = "butt";
}

/** A color moved to gray and toward the surface: an untouched cell of the review layer. */
export function fadeColour(hex: string, surface: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const g = Math.round(0.3 * ((n >> 16) & 255) + 0.59 * ((n >> 8) & 255) + 0.11 * (n & 255));
  const grey = `#${g.toString(16).padStart(2, "0").repeat(3)}`;
  return mix(grey, surface, 0.45);
}

/**
 * The review layer's lines: a curve from each caller cell to the changed cell it calls, in the change's color (made
 * to read against the canvas), an arrowhead at the changed end and a dot at the caller's.
 */
function drawReviewLinks(env: DrawEnv, rv: ReviewPaintEnv, drawn: ReviewDrawn): void {
  const { ctx, scene, geo, cam, theme } = env;
  if (rv.links.length === 0) return;
  const centre = (i: number): Pt => {
    const r = screenRectOf(scene, geo, cam, i);
    return [r.x + r.w / 2, r.y + r.h / 2];
  };
  const inks = new Map<string, string>();
  const inkOf = (kind: string): string => {
    let c = inks.get(kind);
    if (!c) {
      c = inkAgainst(rv.colours[kind] ?? theme.accent, theme.bg, theme.scheme, 3);
      inks.set(kind, c);
    }
    return c;
  };
  const maxW = Math.max(...rv.links.map((l) => l.weight), 1);
  const off = (p: Pt) => p[0] < -40 || p[1] < -40 || p[0] > env.w + 40 || p[1] > env.h + 40;
  ctx.lineCap = "round";
  for (const l of rv.links) {
    const a = centre(l.src);
    const b = centre(l.dst);
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 4) continue;
    const colour = inkOf(l.change);
    drawn.links.push({ src: l.src, dst: l.dst, change: l.change, colour, ...(l.soft ? { soft: true } : {}) });
    if (off(a) && off(b)) continue;
    const bow = Math.min(80, len * 0.2);
    const cx = (a[0] + b[0]) / 2 - (dy / len) * bow;
    const cy = (a[1] + b[1]) / 2 + (dx / len) * bow;
    // A potentially affected consumer's line (to the node one step nearer the change) is faint and dashed.
    ctx.globalAlpha = l.soft ? 0.45 : 0.92;
    ctx.strokeStyle = colour;
    ctx.fillStyle = colour;
    ctx.lineWidth = l.soft ? 1.2 : 1.5 + 1.5 * Math.sqrt(l.weight / maxW);
    ctx.setLineDash(l.soft ? [5, 4] : []);
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.quadraticCurveTo(cx, cy, b[0], b[1]);
    ctx.stroke();
    ctx.setLineDash([]);
    arrowHead(ctx, b[0], b[1], Math.atan2(b[1] - cy, b[0] - cx), 9);
    ctx.beginPath();
    ctx.arc(a[0], a[1], 2.6, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  ctx.lineCap = "butt";
}
