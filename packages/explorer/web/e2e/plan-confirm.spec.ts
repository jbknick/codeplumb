import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AreaEntry,
  type CodePlumbPaths,
  deleteEstimate,
  listEstimates,
  openStore,
  resolvePaths,
  type Store,
  saveEstimate,
  seedTeamCache,
  teamCachePath,
} from "@codeplumb/core";
import { expect, type Page, test } from "playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const cliJs = join(repoRoot, "plugin/dist/cli.js");
const results = join(repoRoot, "test-results/plan-confirm");
const PORT = 47822;

// The repo name every id carries: taken from the origin remote below.
const REPO = "fixture/pnpm-turbo";
const PLAN = "plan:text:0123456789ab";
const SLUG = "packages/utils/src/slug.ts";
const SLUGIFY = `sym:${REPO}:${SLUG}#slugify`;
const VERSION = `sym:${REPO}:${SLUG}#SLUG_VERSION`;
const DATE_FN = `sym:${REPO}:packages/utils/src/date.ts#formatRelativeDate`;
// A chain of six calls, added to the fixture so that one node has callers in every radius tier.
const CHAIN = "packages/utils/src/chain.ts";
const CHAIN_HEAD = `sym:${REPO}:${CHAIN}#step0`;
const CHAIN_SOURCE = [0, 1, 2, 3, 4, 5]
  .map((n) => `export function step${n}(): number {\n  return ${n === 0 ? "1" : `step${n - 1}()`};\n}\n`)
  .join("\n");
const PROPOSED: AreaEntry[] = [
  { id: SLUGIFY, confidence: 0.86 },
  { id: VERSION, confidence: 0.31 },
];

// Plan confirm on the real server: the pnpm-turbo fixture in a temp git repo, indexed with `codeplumb init`, its
// overlay holding a proposed estimate. Motion is forced off. Needs `pnpm build` first.
test.describe.configure({ mode: "serial" });
test.use({
  reducedMotion: "reduce",
  launchOptions: {
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
  },
});

let tmp = "";
let server: ChildProcess | undefined;
let url = "";
let paths: CodePlumbPaths;

function withStore(run: (store: Store) => void): void {
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    run(store);
  } finally {
    store.close();
  }
}
const seed = (area: AreaEntry[]) =>
  withStore((store) => {
    saveEstimate(store, { plan_id: PLAN, state: "proposed", base_sha: "0123456789abcdef", area });
  });

test.beforeAll(async () => {
  test.setTimeout(120_000);
  if (!existsSync(cliJs)) throw new Error("plugin/dist/cli.js is missing: run `pnpm build` first");
  tmp = mkdtempSync(join(tmpdir(), "codeplumb-plan-e2e-"));
  const repo = join(tmp, "pnpm-turbo");
  cpSync(join(repoRoot, "fixtures/pnpm-turbo"), repo, { recursive: true });
  writeFileSync(join(repo, CHAIN), CHAIN_SOURCE);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(tmp, "home"),
    CLAUDE_PLUGIN_DATA: join(tmp, "data"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "CodePlumb Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "CodePlumb Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "ignore" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/fixture/pnpm-turbo.git");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  execFileSync("node", [cliJs, "init"], { cwd: repo, env, stdio: "ignore", timeout: 100_000 });
  paths = resolvePaths(repo, env);
  seed(PROPOSED);

  server = spawn("node", [cliJs, "map", "--no-open", "--port", String(PORT)], {
    cwd: repo,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  url = await new Promise<string>((ok, fail) => {
    let out = "";
    let err = "";
    server?.stdout?.on("data", (c: Buffer) => {
      out += c.toString();
      const line = out.split("\n")[0];
      if (out.includes("\n") && line) ok(line);
    });
    server?.stderr?.on("data", (c: Buffer) => {
      err += c.toString();
    });
    server?.on("exit", (code) => fail(new Error(`codeplumb map exited with ${code}: ${err}`)));
  });
});

test.afterAll(() => {
  server?.kill("SIGINT");
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const WIDE = { width: 1440, height: 900 };
const SIZES = [
  ["", WIDE],
  ["-1280", { width: 1280, height: 800 }],
  ["-narrow", { width: 720, height: 900 }],
] as const;

// A light and a dark picture of the same state at each width. At each, the map ends where the panel starts and
// nothing lies over the panel's top or its foot.
async function shot(page: Page, name: string) {
  mkdirSync(results, { recursive: true });
  for (const [suffix, size] of SIZES) {
    await page.setViewportSize(size);
    await expectMapClearOfPanel(page);
    await expectPanelOnTop(page);
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      // Colors of the kit's controls ease over 150 ms, and a new size re-lays the map: let both settle.
      await page.waitForTimeout(500);
      await page.screenshot({ path: join(results, `${name}${suffix}-${scheme}.png`) });
    }
  }
  await page.setViewportSize(WIDE);
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.waitForTimeout(500);
}

async function expectPanelOnTop(page: Page) {
  await expect
    .poll(() =>
      panel(page).evaluate((el) => {
        const box = el.getBoundingClientRect();
        return [box.top + 24, box.bottom - 24].every((y) =>
          [box.left + 24, box.right - 24].every((x) => el.contains(document.elementFromPoint(x, y))),
        );
      }),
    )
    .toBe(true);
}
const map = (page: Page) => page.locator(".gc-sigma[data-ready=true]");
const toggle = (page: Page) => page.getByTestId("plan-toggle");
const panel = (page: Page) => page.getByTestId("plan-panel");
const rows = (page: Page) => page.getByTestId("plan-row");
const probe = (page: Page) =>
  map(page).evaluate((el) => {
    el.dispatchEvent(new CustomEvent("codeplumb:probe"));
    return JSON.parse((el as HTMLElement).dataset.probe ?? "{}") as {
      scale: number;
      fitScale: number;
      hash: string | number;
      regions: { id: string; x: number; y: number; w: number; h: number }[];
      plan: {
        rings: number;
        tiles: {
          id: string;
          step: number;
          confidence: number;
          labelled: boolean;
          x: number;
          y: number;
          w: number;
          h: number;
        }[];
      } | null;
    };
  });

/** A highlighted tile that the reader can see: its middle is on the map, with no panel, inspector or menu over it. */
async function expectTileInView(page: Page) {
  await expect
    .poll(async () => {
      const tiles = (await probe(page)).plan?.tiles ?? [];
      return map(page).evaluate((el, rects) => {
        const box = el.getBoundingClientRect();
        return rects.some((r) => {
          const x = r.x + r.w / 2;
          const y = r.y + r.h / 2;
          if (x < 0 || y < 0 || x > box.width || y > box.height) return false;
          return document.elementFromPoint(box.x + x, box.y + y) === el;
        });
      }, tiles);
    })
    .toBe(true);
}

/** The map ends where the panel starts: beside it, or above it on a narrow screen. */
async function expectMapClearOfPanel(page: Page) {
  await expect
    .poll(async () => {
      const [m, p] = [await map(page).boundingBox(), await panel(page).boundingBox()];
      return m !== null && p !== null && (m.x + m.width <= p.x || m.y + m.height <= p.y);
    })
    .toBe(true);
}

async function openMap(page: Page, level = "files") {
  await page.goto(`${url}#/project-map?level=${level}`);
  await expect(map(page)).toBeVisible({ timeout: 30_000 });
}

/** Clicks the function's tile: the canvas zooms to it, then the click lands in the middle of the free area. */
async function selectOnMap(page: Page, id: string) {
  await page.getByTestId("graph-canvas").evaluate((el, nodeId) => {
    el.dispatchEvent(new CustomEvent("codeplumb:zoom-to", { detail: { id: nodeId } }));
  }, id);
  await page.waitForTimeout(300);
  const box = await map(page).boundingBox();
  if (!box) throw new Error("no map");
  await page.mouse.click(box.x + (280 + box.width - 60) / 2, box.y + (80 + box.height - 76) / 2);
  await expect.poll(() => decodeURIComponent(page.url())).toContain(`sel=${id}`);
}

test("choosing an estimate highlights its nodes; remove, add and confirm survive a reload", async ({
  page,
}) => {
  await openMap(page, "symbols");
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  await toggle(page).click();
  // One estimate: it is chosen at once.
  await expect(rows(page)).toHaveCount(2);
  await expect(panel(page)).toContainText(SLUG);
  await expect(page.getByTestId("plan-state")).toHaveText("Proposed");
  // A constant has no tile of its own at any level, so it shows on its file's.
  await expect
    .poll(async () => (await probe(page)).plan?.tiles.map((t) => [t.id, t.step]).sort())
    .toEqual([
      [`file:${REPO}:${SLUG}`, 1],
      [SLUGIFY, 3],
    ]);
  // The file's tile holds the function's: only the inner one is labeled. Neither has a caller, so no ring.
  expect((await probe(page)).plan?.tiles.map((t) => [t.id, t.labelled]).sort()).toEqual([
    [`file:${REPO}:${SLUG}`, false],
    [SLUGIFY, true],
  ]);
  expect((await probe(page)).plan?.rings).toBe(0);
  await shot(page, "proposed");

  await page.getByRole("button", { name: "Remove SLUG_VERSION" }).click();
  await expect(rows(page)).toHaveCount(1);
  await selectOnMap(page, DATE_FN);
  await page.getByRole("button", { name: "Add selected node" }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(panel(page)).toContainText("formatRelativeDate");
  // The added function has callers at hop 1 and further: a ring for each.
  await expect(page.getByTestId("plan-radius")).toHaveText(
    /^[1-9]\d* direct, [1-9]\d* potential, 0 reachable$/,
  );
  await expect.poll(async () => (await probe(page)).plan?.rings).toBe(2);
  // Reduced motion: nothing is still animating in the panel.
  expect(await panel(page).evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);
  await shot(page, "edited");

  await page.getByRole("button", { name: "Confirm area" }).click();
  await expect(page.getByTestId("plan-state")).toHaveText("Confirmed");
  await page.reload();
  await expect(map(page)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("plan-state")).toHaveText("Confirmed");
  await expect(rows(page)).toHaveCount(2);
  await expect(panel(page)).toContainText("slugify");
  await expect(panel(page)).toContainText("formatRelativeDate");
  // The reload keeps the selection, so the inspector is open beside the panel: the planned area is still in view.
  await expect(page.locator(".inspector")).toBeVisible();
  await expectMapClearOfPanel(page);
  await expectTileInView(page);
  const inspector = page.locator(".inspector");
  const shownBefore = await inspector.textContent();
  await shot(page, "confirmed");

  // Below 1400 px the inspector gives way, the panel names the selection, and the area is still in view.
  for (const [suffix, size] of SIZES.slice(1)) {
    await test.step(`at ${suffix.slice(1)}`, async () => {
      await page.setViewportSize(size);
      await expect(inspector).toBeHidden();
      await expect(page.getByTestId("plan-selected")).toHaveText("Selected: formatRelativeDate");
      await expectTileInView(page);
    });
  }
  // Closing the layer brings the inspector back as it was.
  await page.setViewportSize(SIZES[1][1]);
  await page.getByRole("button", { name: "Hide the Plan layer" }).click();
  await expect(inspector).toBeVisible();
  await expect.poll(() => inspector.textContent()).toBe(shownBefore);
});

test("ids that left the index are listed apart", async ({ page }) => {
  seed([
    ...PROPOSED,
    { id: DATE_FN, confidence: 0.6 },
    { id: `sym:${REPO}:packages/utils/src/gone.ts#cacheSlug`, confidence: 0.5 },
  ]);
  await openMap(page);
  await toggle(page).click();
  await expect(panel(page)).toContainText("No longer in the index");
  await expect(page.getByTestId("plan-missing")).toContainText("cacheSlug");
  // At the Files level a function shows on its file's tile.
  await expect
    .poll(async () => (await probe(page)).plan?.tiles.map((t) => [t.id, t.confidence]).sort())
    .toEqual([
      [`file:${REPO}:packages/utils/src/date.ts`, 0.6],
      [`file:${REPO}:${SLUG}`, 0.86],
    ]);
  await expect.poll(async () => (await probe(page)).plan?.rings).toBe(2);
  await shot(page, "missing-nodes");
});

test("a 41st node is refused with a message, and the buttons stay in view", async ({ page }) => {
  const indexed: string[] = [];
  withStore((store) => {
    indexed.push(...store.effectiveSymbols({}).map((s) => s.id), ...store.effectiveFiles().map((f) => f.id));
  });
  const rest = indexed.filter((id) => id !== DATE_FN && id !== SLUGIFY && id !== VERSION);
  seed([...PROPOSED, ...rest.slice(0, 38).map((id) => ({ id, confidence: 0.2 }))]);
  await openMap(page, "symbols");
  await toggle(page).click();
  await expect(panel(page)).toContainText("Area 40of 40");
  await selectOnMap(page, DATE_FN);
  await page.getByRole("button", { name: "Add selected node" }).click();
  await expect(panel(page).getByRole("alert")).toHaveText(
    "A planned area holds at most 40 nodes. Remove one to add another.",
  );
  await expect(panel(page)).toContainText("Area 40of 40");
  for (const name of ["Add selected node", "Confirm area", "Hide the Plan layer"])
    await expect(page.getByRole("button", { name })).toBeInViewport({ ratio: 1 });
  await shot(page, "error");
});

test("a node with callers in every tier has a ring for each", async ({ page }) => {
  seed([{ id: CHAIN_HEAD, confidence: 0.9 }]);
  await openMap(page);
  await toggle(page).click();
  await expect(page.getByTestId("plan-radius")).toHaveText("1 direct, 2 potential, 2 reachable");
  await expect.poll(async () => (await probe(page)).plan?.rings).toBe(3);
  await expectTileInView(page);
  await shot(page, "reachable");
});

test("zooming right after the panel opens is not undone by a re-layout", async ({ page }) => {
  seed(PROPOSED);
  await openMap(page, "symbols");
  await expect(toggle(page)).toBeVisible();
  // In the page, so the zoom lands between the canvas narrowing and the re-layout that the new size asks for.
  await page.evaluate(async (id) => {
    const box = document.querySelector(".gc-sigma") as HTMLElement;
    const wide = box.clientWidth;
    (document.querySelector("[data-testid=plan-toggle]") as HTMLElement).click();
    while (box.clientWidth === wide) await new Promise(requestAnimationFrame);
    await new Promise((done) => setTimeout(done, 50));
    document
      .querySelector("[data-testid=graph-canvas]")
      ?.dispatchEvent(new CustomEvent("codeplumb:zoom-to", { detail: { id } }));
  }, DATE_FN);
  const zoomed = async () => {
    const { scale, fitScale } = await probe(page);
    return scale / fitScale;
  };
  await expect.poll(zoomed).toBeGreaterThan(2);
  // A re-layout made for the new size would land after the zoom.
  await page.waitForTimeout(600);
  expect(await zoomed()).toBeGreaterThan(2);
});

/** Where the utils workspace's box is drawn, once the camera has stopped. */
async function placeOfUtils(page: Page) {
  await page.waitForTimeout(500);
  const box = await map(page).boundingBox();
  const region = (await probe(page)).regions.find((r) => r.id.endsWith("utils"));
  if (!box || !region) throw new Error("utils is not drawn");
  return { x: Math.round(box.x + region.x), y: Math.round(box.y + region.y) };
}

test("opening and closing layers leaves a zoomed map where it was", async ({ page }) => {
  seed(PROPOSED);
  const cache = teamCachePath(paths);
  seedTeamCache(cache, join(repoRoot, "fixtures/team-changesets/change-sets.json"));
  try {
    await openMap(page, "symbols");
    await expect(toggle(page)).toBeVisible();
    const openAndClose = async () => {
      const before = await placeOfUtils(page);
      for (let i = 0; i < 3; i++) {
        await toggle(page).click();
        await expect(rows(page)).toHaveCount(2);
        await toggle(page).click();
        await expect(panel(page)).toHaveCount(0);
      }
      expect(await placeOfUtils(page)).toEqual(before);
      // By way of the Team layer: Plan, then Team, then close.
      await toggle(page).click();
      await expect(rows(page)).toHaveCount(2);
      await page.getByTestId("team-toggle").click();
      await expect(page.getByTestId("team-panel")).toBeVisible();
      await page.getByTestId("team-toggle").click();
      await expect(page.getByTestId("team-panel")).toHaveCount(0);
      expect(await placeOfUtils(page)).toEqual(before);
    };
    await map(page).hover();
    await page.mouse.wheel(0, -200);
    await openAndClose();
    await selectOnMap(page, DATE_FN);
    await expect(page.locator(".inspector")).toBeVisible();
    await openAndClose();
  } finally {
    rmSync(cache, { force: true });
  }
});

test("a press the browser cancels selects nothing and does not hold the layout", async ({ page }) => {
  seed(PROPOSED);
  await openMap(page);
  await page.waitForTimeout(500);
  const box = await map(page).boundingBox();
  const region = (await probe(page)).regions.find((r) => r.id.endsWith("utils"));
  if (!box || !region) throw new Error("utils is not drawn");
  const cancelledPress = async () => {
    await page.mouse.move(box.x + region.x + region.w / 2, box.y + region.y + region.h / 2);
    await page.mouse.down();
    await map(page).evaluate((el) => el.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1 })));
  };
  await cancelledPress();
  await page.mouse.up();
  await page.waitForTimeout(300);
  expect(page.url()).not.toContain("sel=");
  const { hash } = await probe(page);
  await cancelledPress();
  await page.setViewportSize({ width: 720, height: 900 });
  await expect.poll(async () => (await probe(page)).hash).not.toBe(hash);
  await page.mouse.up();
});

test("below 1400px focus, Escape and Filters work beside the hidden inspector", async ({ page }) => {
  seed(PROPOSED);
  await openMap(page, "symbols");
  await toggle(page).click();
  await expect(rows(page)).toHaveCount(2);
  await selectOnMap(page, DATE_FN);
  const inspector = page.locator(".inspector");
  await inspector.getByRole("button", { name: "Show callers & callees" }).focus();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(inspector).toBeHidden();
  await expect(panel(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  await expect(page.getByTestId("plan-selected")).toContainText("formatRelativeDate");
  await page.getByRole("button", { name: /Filters/ }).click();
  const sheet = page.getByTestId("filters-sheet");
  await expect(sheet).toBeVisible();
  await expect
    .poll(async () => {
      const [s, p] = [await sheet.boundingBox(), await panel(page).boundingBox()];
      return s !== null && p !== null && s.x + s.width <= p.x;
    })
    .toBe(true);
  // Escape still closes the sheet, and the selection is the inspector's again when the window widens.
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await page.setViewportSize(WIDE);
  await expect(inspector).toContainText("formatRelativeDate");
  await page.keyboard.press("Escape");
  await expect(inspector).toHaveCount(0);
});

test("keyboard only: reach Plan, remove a row and confirm", async ({ page }) => {
  seed(PROPOSED);
  await openMap(page);
  const tabTo = async (name: string) => {
    for (let i = 0; i < 120; i++) {
      await page.keyboard.press("Tab");
      const at = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return el?.getAttribute("aria-label") ?? el?.textContent?.trim() ?? "";
      });
      if (at === name) return;
    }
    throw new Error(`Tab never reached ${name}`);
  };
  await tabTo("Plan");
  await page.keyboard.press("Enter");
  await expect(rows(page)).toHaveCount(2);
  await expect(panel(page)).toBeFocused();
  await tabTo("Remove slugify");
  await page.keyboard.press("Enter");
  await expect(rows(page)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Remove SLUG_VERSION" })).toBeFocused();
  await tabTo("Confirm area");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("plan-state")).toHaveText("Confirmed");
});

test("with no estimates the panel says how to make one", async ({ page }) => {
  withStore((store) => {
    for (const e of listEstimates(store)) deleteEstimate(store, e.plan_id);
  });
  await openMap(page);
  await toggle(page).click();
  await expect(page.getByTestId("plan-empty")).toContainText(
    "No estimates yet.Run /codeplumb:plan with a description of the change.",
  );
  await shot(page, "empty");
});
