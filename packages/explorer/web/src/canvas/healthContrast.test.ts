// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildHierarchy } from "../../mock/hierarchy.ts";
import { STEP_MIX } from "../health.ts";
import { kindTier } from "./hierarchy.ts";
import { computeLayout } from "./layout.ts";
import { drawMap, stepTint } from "./mapDraw.ts";
import { buildScene, layoutInputFor } from "./scene.ts";
import { type CanvasTheme, contrastRatio, readTheme } from "./style.ts";

/** The theme colors the app really ships: the canvas reads these CSS variables. */
const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const darkAt = css.indexOf("\n@media (prefers-color-scheme: dark)");
const themeOf = (scheme: "light" | "dark"): CanvasTheme => {
  const block = scheme === "light" ? css.slice(0, darkAt) : css.slice(darkAt);
  const get = (name: string) => {
    const found = new RegExp(`\\s--${name}: (#[0-9a-f]{6});`).exec(block)?.[1];
    if (!found) throw new Error(`no --${name} in the ${scheme} theme`);
    return found;
  };
  return {
    ...readTheme(null),
    scheme,
    bg: get("bg"),
    surface: get("surface"),
    text: get("text"),
    muted: get("muted"),
    accent: get("accent"),
  };
};

const SCHEMES = ["light", "dark"] as const;
const STEPS = STEP_MIX.map((_, step) => step);

describe("text on the health fills", () => {
  const base = { colour: "", box: "", sep: "", ink: "", sub: "" };
  const none = { ...base, folder: ["", ""], band: ["", "", ""], file: ["", ""] } as Parameters<
    typeof stepTint
  >[2];

  it.each(SCHEMES)("is at least 4.5:1 on every shaded surface at every step (%s)", (scheme) => {
    for (const step of STEPS) {
      const t = stepTint(themeOf(scheme), step, none);
      const surfaces = { box: t.box, folder: t.folder, band: t.band, file: t.file };
      for (const [surface, fills] of Object.entries(surfaces)) {
        for (const fill of [fills].flat()) {
          for (const text of [t.ink, t.sub]) {
            expect(contrastRatio(text, fill), `step ${step} ${surface} ${fill}`).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }
  });

  it.each(SCHEMES)("uses those text colors for every label of a shaded box (%s)", async (scheme) => {
    const { nodes, edges } = buildHierarchy();
    // Every other file loses its functions: only a childless file has the second line with its function count.
    const bare = new Set(nodes.filter((n) => n.kind === "file").flatMap((n, k) => (k % 2 ? [n.id] : [])));
    const scene = buildScene(
      nodes.filter((n) => !bare.has(n.parent ?? "")),
      edges,
      "nested-elk",
    );
    const out = await computeLayout(layoutInputFor(scene, "nested-elk", null));
    if (!out.map) throw new Error("no map geometry");
    const theme = themeOf(scheme);
    const steps = new Map(scene.roots.map((r) => [scene.nodes[r]?.id ?? "", 4]));
    const texts: { text: string; colour: string; font: string }[] = [];
    const state: Record<string, unknown> = {};
    const ctx = new Proxy(state, {
      get: (t, key: string) => {
        if (key === "measureText") return (text: string) => ({ width: text.length * 6 });
        if (key === "fillText")
          return (text: string) =>
            texts.push({ text, colour: t.fillStyle as string, font: t.font as string });
        return t[key] ?? (() => {});
      },
      set: (t, key: string, value) => {
        t[key] = value;
        return true;
      },
    }) as unknown as CanvasRenderingContext2D;
    const b = out.map.bounds;
    drawMap({
      ctx,
      w: b.w * 30,
      h: b.h * 30,
      scene,
      geo: out.map,
      theme,
      cam: { scale: 30, tx: -b.x * 30, ty: -b.y * 30 },
      selected: null,
      hovered: null,
      highlightWs: null,
      showDeclared: false,
      bright: null,
      links: [],
      hoverEdge: null,
      health: { from: steps, to: steps, progress: 1, reserve: new Map() },
    });
    // The file sublabel is the only 10px regular text ending in "fn".
    expect(texts.some((t) => t.font.startsWith("400 10px") && / fn$/.test(t.text))).toBe(true);
    // Function chips and rank numbers sit on fills of their own, not on the health step's.
    const chips = new Set(scene.nodes.filter((x) => kindTier(x.kind) >= 3).map((x) => x.label));
    const shaded = texts.filter((t) => !chips.has(t.text) && !/^\d+$|…$/.test(t.text));
    expect(shaded.filter((t) => t.colour !== theme.text)).toEqual([]);
  });
});
