// Regenerates the README's screenshots and GIF in docs/readme/ from the running app on PUBLIC data only:
//   - the real server (`codeplumb map`) on a temp copy of fixtures/pnpm-turbo (plus a `feature` branch for the review
//     view), and
//   - the explorer's mock API with its synthetic `scenario=large` / `scenario=hub` / `scenario=dups` /
//     `scenario=crossstack` data (web/mock).
// Never point this at a private repo. Run: `pnpm build && pnpm readme:media` (or `pnpm tsx scripts/readme-media.ts`).
// Options: --only <name,name>  regenerate just those PNGs (names without .png, or `gif`).
//          --gif                also regenerate explorer-tour.gif and settlements-traffic.gif. The GIFs are NOT
//                              rewritten otherwise: their frames are captured mid-animation (camera flight, 3D orbit,
//                              traffic), so they are not byte-stable between runs.
// The 3D settlements stills are taken with reduced motion, so the traffic stands still where it is at t = 0.
// The PNGs are deterministic: every shot waits for the data (data-ready), the camera (no data-moving) and then for two
// identical consecutive screenshots. A shot that differs from the committed PNG only by anti-aliasing noise (a few
// levels per channel) leaves the file untouched, so two runs leave `git status --short docs/readme` empty.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import gifenc from "gifenc";

// playwright is an explorer devDependency; resolve it from there rather than adding a second copy.
const require = createRequire(
  resolve(dirname(fileURLToPath(import.meta.url)), "../packages/explorer/package.json"),
);
const { chromium } = require("playwright") as typeof import("playwright");
type Page = import("playwright").Page;
type Browser = import("playwright").Browser;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "docs/readme");
const cliJs = join(root, "plugin/dist/cli.js");
const only = (() => {
  const i = process.argv.indexOf("--only");
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return v ? new Set(v.split(",")) : undefined;
})();
const withGif = process.argv.includes("--gif");
const want = (name: string) => (name === "gif" ? withGif || !!only?.has("gif") : !only || only.has(name));

// Software GL (SwiftShader) first: it renders the same pixels on every machine and run, which the double-run check
// needs. Metal is only a fallback; its shots can differ by a few anti-aliasing levels between runs.
const GL_ARGS = [
  [
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--ignore-gpu-blocklist",
    "--disable-gpu-rasterization",
  ],
  [
    "--use-gl=angle",
    "--use-angle=metal",
    "--enable-gpu",
    "--ignore-gpu-blocklist",
    "--disable-gpu-rasterization",
  ],
];

async function launch(): Promise<Browser> {
  for (const args of GL_ARGS) {
    const browser = await chromium.launch({ args });
    const page = await browser.newPage();
    const ok = await page.evaluate(() => !!document.createElement("canvas").getContext("webgl2"));
    await page.close();
    if (ok) {
      console.log(`WebGL ok with ${args[1]}`);
      return browser;
    }
    await browser.close();
  }
  throw new Error("no WebGL in headless Chromium");
}

function sh(cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) {
  return execFileSync(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }).toString();
}

/** Mock explorer (built UI plus synthetic API). */
async function startMock(port: number): Promise<ChildProcess> {
  // A leftover mock from an earlier run would serve stale data and make the shots differ: refuse to reuse one.
  const busy = await fetch(`http://127.0.0.1:${port}/api/meta`).then(
    () => true,
    () => false,
  );
  if (busy) throw new Error(`port ${port} is already serving: stop that mock or set MOCK_PORT`);
  const child = spawn("pnpm", ["exec", "tsx", "web/mock/server.ts"], {
    cwd: join(root, "packages/explorer"),
    env: { ...process.env, MOCK_PORT: String(port) },
    stdio: "ignore",
    detached: true, // own process group: `pnpm exec tsx` leaves a grandchild that a plain kill would orphan
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/meta`)).ok) return child;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("mock server did not start");
}

/** Real server on a temp copy of fixtures/pnpm-turbo. Returns the URL (with its token) and a cleanup. */
async function startReal(): Promise<{ url: string; stop: () => void }> {
  const tmp = mkdtempSync(join(tmpdir(), "codeplumb-readme-"));
  const repo = join(tmp, "pnpm-turbo");
  cpSync(join(root, "fixtures/pnpm-turbo"), repo, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(tmp, "home"),
    CLAUDE_PLUGIN_DATA: join(tmp, "data"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Example",
    GIT_AUTHOR_EMAIL: "example@example.com",
    GIT_COMMITTER_NAME: "Example",
    GIT_COMMITTER_EMAIL: "example@example.com",
    // Fixed dates, so the commit sha shown in the top bar is the same on every run.
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  sh("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: repo, env });
  sh("git", ["add", "-A"], { cwd: repo, env });
  sh("git", ["commit", "-q", "-m", "fixture"], { cwd: repo, env });
  // A `feature` branch for the review view: Button's props gain `size`, slug.ts gains slugifyAll and getPost's body
  // changes (its callers' importers make a chain two steps out, #173). The index and the checked-out tree stay at
  // `main`, so every other shot is unchanged.
  sh("git", ["checkout", "-q", "-b", "feature"], { cwd: repo, env });
  const button = join(repo, "packages/ui/src/button.tsx");
  writeFileSync(
    button,
    readFileSync(button, "utf8").replace(
      "{ label, onClick }: { label: string; onClick?: () => void }",
      "{ label, onClick, size }: { label: string; onClick?: () => void; size?: number }",
    ),
  );
  const slug = join(repo, "packages/utils/src/slug.ts");
  writeFileSync(
    slug,
    `${readFileSync(slug, "utf8")}export function slugifyAll(xs: string[]): string[] {\n  return xs.map(slugify);\n}\n`,
  );
  const queries = join(repo, "packages/db/src/queries.ts");
  writeFileSync(
    queries,
    readFileSync(queries, "utf8").replace("where(eq(posts.id, id))", "where(eq(posts.id, id)).limit(1)"),
  );
  sh("git", ["add", "-A"], { cwd: repo, env });
  sh("git", ["commit", "-q", "-m", "feature"], { cwd: repo, env });
  sh("git", ["checkout", "-q", "main"], { cwd: repo, env });
  sh("node", [cliJs, "init", "--no-precise"], { cwd: repo, env });
  const server = spawn("node", [cliJs, "map", "--no-open"], {
    cwd: repo,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((ok, fail) => {
    let buf = "";
    server.stdout?.on("data", (c: Buffer) => {
      buf += c.toString();
      const line = buf.split("\n")[0];
      if (buf.includes("\n") && line) ok(line);
    });
    server.on("exit", (code) => fail(new Error(`codeplumb map exited with ${code}`)));
  });
  return {
    url,
    stop: () => {
      server.kill("SIGINT");
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function newPage(browser: Browser, scheme: "light" | "dark" = "light", still = false): Promise<Page> {
  // `still`: reduced motion, so the 3D settlements stand still (traffic drawn where it is at t = 0) and two
  // screenshots in a row are identical.
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    colorScheme: scheme,
    reducedMotion: still ? "reduce" : "no-preference",
  });
  return ctx.newPage();
}

/** Indexed (256-color) PNG of a screenshot: used only when the true-color PNG is over the size limit. */
async function indexedPng(page: Page, png: Buffer): Promise<Buffer> {
  const helper = await page.context().newPage();
  const b64 = await helper.evaluate(async (data) => {
    const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const g = c.getContext("2d") as OffscreenCanvasRenderingContext2D;
    g.drawImage(bmp, 0, 0);
    const px = g.getImageData(0, 0, bmp.width, bmp.height).data;
    let s = "";
    for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000));
    return btoa(s);
  }, png.toString("base64"));
  await helper.close();
  const rgba = new Uint8ClampedArray(Buffer.from(b64, "base64"));
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  const palette = gifenc.quantize(rgba, 256, { format: "rgb565" });
  const index = gifenc.applyPalette(rgba, palette, "rgb565");
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++)
    Buffer.from(index.buffer, index.byteOffset + y * w, w).copy(raw, y * (w + 1) + 1);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 3;
  const plte = Buffer.concat(
    palette.map((c) => Buffer.from([c[0] as number, c[1] as number, c[2] as number])),
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("PLTE", plte),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * True when `next` shows the same picture as the PNG already on disk: same size and no pixel more than a few levels
 * apart. Chromium's anti-aliasing of rounded corners (the native search input, for one) flips by a level or two between
 * runs; rewriting the file for that would only churn the repo without changing what the picture shows.
 */
async function samePicture(page: Page, current: Buffer, next: Buffer): Promise<boolean> {
  const helper = await page.context().newPage();
  try {
    return await helper.evaluate(
      async ({ a, b }) => {
        // (No named inner functions: tsx would inject a `__name` helper that does not exist in the page.)
        const [x, y] = await Promise.all(
          [a, b].map(async (data) => {
            const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
            const c = new OffscreenCanvas(bmp.width, bmp.height);
            const g = c.getContext("2d") as OffscreenCanvasRenderingContext2D;
            g.drawImage(bmp, 0, 0);
            return g.getImageData(0, 0, bmp.width, bmp.height);
          }),
        );
        if (!x || !y) return false;
        if (x.width !== y.width || x.height !== y.height) return false;
        for (let i = 0; i < x.data.length; i++) {
          if (Math.abs((x.data[i] as number) - (y.data[i] as number)) > 8) return false;
        }
        return true;
      },
      { a: current.toString("base64"), b: next.toString("base64") },
    );
  } finally {
    await helper.close();
  }
}

async function save(page: Page, name: string) {
  mkdirSync(out, { recursive: true });
  const file = join(out, `${name}.png`);
  // The curation overlay loads after the first paint: SideNav's `Saved views` section appears with it.
  await page.getByTestId("saved-views").waitFor({ timeout: 30_000 });
  let png = await page.screenshot({ animations: "disabled" });
  let note = "";
  if (png.length > 400 * 1024) {
    png = await indexedPng(page, png);
    note = " (256 colors)";
  }
  if (existsSync(file) && (await samePicture(page, readFileSync(file), png))) {
    note += " (unchanged)";
  } else {
    writeFileSync(file, png);
  }
  const kb = Math.round(statSync(file).size / 1024);
  console.log(`${name}.png ${kb} KB${note}`);
  if (kb > 400) throw new Error(`${name}.png is ${kb} KB (limit 400)`);
}

const MAP = "http://127.0.0.1";
const canvas = (page: Page) => page.getByTestId("graph-canvas");
const surface = (page: Page) => canvas(page).locator(".gc-sigma");

/** Wait until the 2D canvas camera is not animating (`data-moving` is set while a flight or zoom step runs). */
async function cameraIdle(page: Page) {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.locator(".gc-sigma:not([data-moving])").waitFor({ timeout: 30_000 });
}

/** Park the pointer away from the canvas, then wait until two consecutive screenshots are byte-identical. */
async function settle(page: Page) {
  await page.mouse.move(2, 2);
  let prev: Buffer | undefined;
  for (let i = 0; i < 60; i++) {
    const png = await page.screenshot({ animations: "disabled" });
    if (prev?.equals(png)) return;
    prev = png;
    await sleep(150);
  }
  throw new Error("the page never stopped changing");
}

async function openMap2d(page: Page, base: string, level: string, extra = "") {
  await page.goto(`${base}/#/project-map?level=${level}${extra}`);
  await page.locator(".gc-sigma[data-ready=true]").waitFor({ timeout: 30_000 });
  if (level === "dirs") await page.locator(".gc-sigma[data-mosaic=true]").waitFor({ timeout: 30_000 });
  await page.locator(".gc-sigma[data-ready=true]").waitFor();
  await cameraIdle(page);
  await settle(page);
}

async function zoomTo(page: Page, id: string) {
  await canvas(page).evaluate((el, nodeId) => {
    el.dispatchEvent(new CustomEvent("codeplumb:zoom-to", { detail: { id: nodeId } }));
  }, id);
  await cameraIdle(page);
  await settle(page);
}

async function openCity(page: Page, base: string, level: string, extra = "") {
  await page.goto(`${base}/#/map-3d?level=${level}&style=city${extra}`);
  await page.getByTestId("map3d-canvas").locator("canvas").waitFor();
  await page.locator(".map3d[data-ready='true'][data-style='city']").waitFor({ timeout: 30_000 });
  await settle(page);
}

/** The default 3D style (#114): settlements, roads and traffic. */
async function openSettlements(page: Page, url: string, view?: "Street level" | string) {
  await page.goto(url);
  await page.getByTestId("map3d-canvas").locator("canvas").waitFor();
  await page.locator(".map3d[data-ready='true'][data-style='settlements']").waitFor({ timeout: 30_000 });
  await page.locator("[data-testid=map3d-canvas][data-frames]").waitFor();
  if (view === "Street level") {
    await page.getByTestId("filters-toggle").click();
    await page.getByRole("button", { name: "Street level" }).click();
    await page.getByTestId("filters-toggle").click();
  } else if (view) {
    await page.getByTestId("filters-toggle").click();
    await page.locator(".map3d-legend-row").filter({ hasText: view }).first().click();
    if ((await page.getByRole("complementary", { name: "Filters" }).count()) > 0) {
      await page.getByTestId("filters-toggle").click();
    }
  }
  await sleep(view ? 900 : 300);
  await settle(page);
}

async function openEgo(page: Page, url: string) {
  await page.goto(url);
  await canvas(page).locator("canvas[data-ready=true]").waitFor({ timeout: 30_000 });
  await settle(page);
}

/** Zoom into the biggest workspace of the large mock, one more step, and pan into a folder (as the e2e does). */
async function zoomedFiles(page: Page) {
  await zoomTo(page, "ws:@acme-platform-monorepo/api");
  const probe = JSON.parse(
    await surface(page).evaluate((el) => {
      el.dispatchEvent(new CustomEvent("codeplumb:probe"));
      return (el as HTMLElement).dataset.probe ?? "{}";
    }),
  ) as { regions: { id: string; x: number; y: number }[] };
  const api = probe.regions.find((r) => r.id === "ws:@acme-platform-monorepo/api");
  const box = await surface(page).boundingBox();
  if (!api || !box) throw new Error("api box missing");
  await page.mouse.move(box.x + api.x + 10, box.y + api.y + 10);
  await page.mouse.wheel(0, -420);
  await cameraIdle(page);
  // Pan into a folder: the drag moves the camera synchronously with the pointer, so wait for the pointer to be up and
  // the camera idle rather than a fixed time.
  await page.mouse.move(box.x + 700, box.y + 520);
  await page.mouse.down();
  await page.mouse.move(box.x + 560, box.y + 250, { steps: 10 });
  await page.mouse.up();
  await cameraIdle(page);
  await canvas(page).getByTestId("map-crumb").waitFor();
  await settle(page);
}

async function stills(browser: Browser, mockBase: string) {
  const page = await newPage(browser);
  if (want("project-map-workspaces")) {
    await openMap2d(page, mockBase, "workspaces", "&scenario=large");
    await save(page, "project-map-workspaces");
  }
  if (want("project-map-folders")) {
    await openMap2d(page, mockBase, "dirs", "&scenario=large");
    await save(page, "project-map-folders");
  }
  if (want("project-map-files-zoomed")) {
    await openMap2d(page, mockBase, "files", "&scenario=large");
    await zoomedFiles(page);
    await save(page, "project-map-files-zoomed");
  }
  if (want("team-layer")) {
    // The mock's `team` scenario: three open pull requests by two made-up people on the synthetic pnpm-turbo-like map.
    // Filters starts collapsed so every area is wide enough to show its files, and one change set is picked.
    const p = await newPage(browser, "light", true);
    await openMap2d(p, mockBase, "files", "&scenario=team");
    await p.getByTestId("team-toggle").click();
    await p.getByTestId("team-entry").filter({ hasText: "#214" }).locator(".team-entry-btn").click();
    await p.getByTestId("team-rings").waitFor();
    await settle(p);
    await save(p, "team-layer");
    await p.context().close();
  }
  if (want("team-views")) {
    // The mock's `team` scenario again: SideNav's inline Saved views section shows one view of your own and the team's
    // views under `Team` with the Default badge, alongside the floating read-only TeamViewBar.
    const p = await newPage(browser, "light", true);
    const spec = { view: "project-map", level: "files", hidden: [], groups: [], filters: {} };
    await p.request.put(`${mockBase}/api/overlay/views/api-trace`, { data: { name: "Api trace", spec } });
    await openMap2d(p, mockBase, "files", "&scenario=team&saved=ownership-map");
    await p.getByTestId("team-views-list").waitFor();
    await p.getByTestId("team-views-list").scrollIntoViewIfNeeded();
    await settle(p);
    await save(p, "team-views");
    await p.request.delete(`${mockBase}/api/overlay/views/api-trace`);
    await p.context().close();
  }
  if (want("city-workspaces")) {
    await openCity(page, mockBase, "workspaces", "&scenario=large");
    await save(page, "city-workspaces");
  }
  if (want("city-files")) {
    await openCity(page, mockBase, "files", "&scenario=large");
    await save(page, "city-files");
  }
  if (want("duplicates")) {
    // The mock's `dups` scenario: 22 groups of copies over 7 made-up workspaces, first group open.
    await page.goto(`${mockBase}/#/duplicates?scenario=dups`);
    await page
      .getByRole("list", { name: "Duplicate groups, biggest first" })
      .getByRole("button")
      .first()
      .waitFor();
    await page
      .getByRole("region", { name: /Compare/ })
      .getByText(/differing line/)
      .waitFor();
    await page.mouse.move(2, 2);
    await sleep(500);
    await save(page, "duplicates");
  }
  if (want("caller-graph")) {
    // The mock's `hub` scenario: one shared component with 221 callers, grouped by folder.
    const { hubFocus } = await import("../packages/explorer/web/mock/hubEgo.ts");
    await openEgo(page, `${mockBase}/#/ego?focus=${encodeURIComponent(hubFocus)}&sel=&scenario=hub`);
    await save(page, "caller-graph");
  }
  // The cross-stack views (#48) on the mock's synthetic shop app (`scenario=crossstack`), filters panel collapsed.
  const crossStack: [string, string][] = [
    ["endpoints", "endpoints"],
    ["page-api", "page-api"],
    ["api-tables", "api-tables"],
    [
      "feature-path",
      `feature-path?focus=${encodeURIComponent("route:pnpm-turbo:@shop/web:/orders/$orderId")}&sel=`,
    ],
    ["table-usage", `table-usage?focus=${encodeURIComponent("table:pnpm-turbo:orders")}&sel=`],
  ];
  for (const [name, hash] of crossStack) {
    if (!want(name)) continue;
    await page.goto(`${mockBase}/#/${hash}${hash.includes("?") ? "&" : "?"}scenario=crossstack`);
    await page.locator("canvas.flow-canvas[data-ready=true]").waitFor({ timeout: 30_000 });
    await page.mouse.move(2, 2);
    await settle(page);
    await save(page, name);
  }
  await page.context().close();

  for (const scheme of ["light", "dark"] as const) {
    const name = scheme === "light" ? "settlements" : "settlements-dark";
    if (!want(name)) continue;
    const p = await newPage(browser, scheme, true);
    await openSettlements(p, `${mockBase}/#/map-3d?scenario=large`);
    await save(p, name);
    await p.context().close();
  }
  if (want("settlements-street")) {
    const p = await newPage(browser, "light", true);
    await openSettlements(p, `${mockBase}/#/map-3d?scenario=large`, "Street level");
    await save(p, "settlements-street");
    await p.context().close();
  }
  if (want("settlements-town")) {
    const p = await newPage(browser, "light", true);
    await openSettlements(p, `${mockBase}/#/map-3d?scenario=large`, "types");
    await save(p, "settlements-town");
    await p.context().close();
  }

  if (want("project-map-dark")) {
    const dark = await newPage(browser, "dark");
    await openMap2d(dark, mockBase, "workspaces", "&scenario=large");
    await save(dark, "project-map-dark");
    await dark.context().close();
  }
}

async function fixtureStills(browser: Browser) {
  if (
    !want("fixture-project-map") &&
    !want("fixture-caller-graph") &&
    !want("fixture-settlements") &&
    !want("fixture-review") &&
    !want("fixture-review-3d") &&
    !want("fixture-review-rings")
  )
    return;
  const real = await startReal();
  try {
    const page = await newPage(browser);
    const base = real.url.replace(/#.*$/, "");
    if (want("fixture-project-map")) {
      await page.goto(real.url);
      await page.locator(".gc-sigma[data-ready=true]").waitFor({ timeout: 30_000 });
      await page.getByTestId("filters-toggle").click();
      await page
        .getByRole("radiogroup", { name: "Detail level" })
        .getByRole("radio", { name: "Files" })
        .click();
      await page.getByTestId("filters-toggle").click();
      await page.locator(".gc-sigma[data-ready=true]").waitFor();
      await cameraIdle(page);
      await settle(page);
      await save(page, "fixture-project-map");
    }
    if (want("fixture-caller-graph")) {
      await page.goto(real.url);
      await page.getByRole("tab", { name: "Function ego graph" }).click();
      await page.keyboard.press("ControlOrMeta+k");
      const search = page.getByRole("combobox", { name: "Search symbols" });
      await search.fill("Button");
      await page
        .getByRole("option", { name: /Button/ })
        .first()
        .waitFor();
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Graph" }).click();
      await canvas(page).locator("canvas[data-ready=true]").waitFor({ timeout: 30_000 });
      await settle(page);
      await save(page, "fixture-caller-graph");
    }
    if (want("fixture-review")) {
      // The review on the 2D map (#167), nothing selected: the whole affected chain, directly affected code with
      // solid lines to the change and potentially affected code with dashed lines one step nearer (#173).
      await page.goto(`${base}#/review?range=main...feature`);
      await page.locator("[data-testid=review-canvas][data-ready=true]").waitFor({ timeout: 30_000 });
      await page.locator(".gc-sigma[data-ready=true]").waitFor({ timeout: 30_000 });
      await page.getByTestId("review-totals").waitFor();
      await page.getByRole("button", { name: "Fit" }).click();
      await cameraIdle(page);
      await settle(page);
      await save(page, "fixture-review");
    }
    if (want("fixture-review-rings")) {
      // Button in focus: its direct callers strong, its potential ones soft, the rest faded (#169).
      const focusButton = encodeURIComponent("sym:pnpm-turbo:packages/ui/src/button.tsx#Button");
      await page.goto(`${base}#/review?range=main...feature&mode=rings&sel=${focusButton}`);
      await page.locator("[data-testid=review-canvas][data-mode=rings]").waitFor({ timeout: 30_000 });
      await settle(page);
      await save(page, "fixture-review-rings");
    }
    await page.context().close();
    if (want("fixture-settlements")) {
      const p = await newPage(browser, "light", true);
      await openSettlements(p, `${base}#/map-3d`);
      await save(p, "fixture-settlements");
      await p.context().close();
    }
    if (want("fixture-review-3d")) {
      const p = await newPage(browser, "light", true);
      await p.goto(`${base}#/review?range=main...feature&map=3d`);
      await p.locator(".map3d[data-ready='true'][data-style='settlements']").waitFor({ timeout: 30_000 });
      await p.locator("[data-testid=map3d-canvas][data-review]").waitFor({ timeout: 30_000 });
      await p.locator("[data-testid=map3d-canvas][data-frames]").waitFor();
      await settle(p);
      await save(p, "fixture-review-3d");
      await p.context().close();
    }
  } finally {
    real.stop();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// GIFs: the tour switches the 2D levels, then shows the 3D settlements with their traffic and orbits them; the traffic
// GIF is a close-up of vehicles on the roads. Frames are PNG screenshots, downscaled to 900 px wide in a
// helper page (canvas drawImage) and encoded with gifenc (pure JS, no ffmpeg).

const GIF_W = 900;
const GIF_H = 562;

interface Frame {
  png: Buffer;
  delay: number;
}

async function gif(browser: Browser, mockBase: string) {
  const page = await newPage(browser);
  const frames: Frame[] = [];
  const snap = async (delay = 100, repeat = 1) => {
    const png = await page.screenshot();
    for (let i = 0; i < repeat; i++) frames.push({ png, delay });
  };

  // 2D: workspaces -> folders -> files -> zoom into the biggest workspace.
  await openMap2d(page, mockBase, "workspaces", "&scenario=large");
  await snap(1100);
  await page.getByTestId("filters-toggle").click();
  const levels = page.getByRole("radiogroup", { name: "Detail level" });
  await levels.getByRole("radio", { name: "Folders" }).click();
  await page.locator(".gc-sigma[data-mosaic=true]").waitFor({ timeout: 30_000 });
  await page.mouse.move(2, 2);
  await sleep(900);
  await snap(1100);
  await levels.getByRole("radio", { name: "Files" }).click();
  await page.getByTestId("filters-toggle").click();
  await page.locator(".gc-sigma[data-ready=true]").waitFor();
  await page.mouse.move(2, 2);
  await sleep(900);
  await snap(900);
  // A smooth zoom: a few frames while the camera flies into the biggest workspace.
  await canvas(page).evaluate((el) => {
    el.dispatchEvent(
      new CustomEvent("codeplumb:zoom-to", { detail: { id: "ws:@acme-platform-monorepo/api" } }),
    );
  });
  for (let i = 0; i < 4; i++) {
    await sleep(120);
    await snap(100);
  }
  await sleep(700);
  await page.mouse.move(2, 2);
  await snap(800);

  // 3D settlements, with the traffic moving, then a slow orbit by dragging the scene.
  await page.goto(`${mockBase}/#/map-3d?scenario=large`);
  await page.locator(".map3d[data-ready='true'][data-style='settlements']").waitFor({ timeout: 30_000 });
  await page.mouse.move(2, 2);
  await sleep(1200);
  for (let i = 0; i < 8; i++) {
    await sleep(80);
    await snap(100);
  }
  const box = await page.getByTestId("map3d-canvas").boundingBox();
  if (!box) throw new Error("3D canvas has no box");
  const cx = box.x + box.width * 0.5;
  const cy = box.y + box.height * 0.55;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  const steps = 40;
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(cx + i * 8, cy - i * 0.8);
    await sleep(60);
    await snap(100);
  }
  await page.mouse.up();
  await snap(700);
  await page.context().close();
  await writeGif(browser, frames, "explorer-tour.gif");
}

/** Traffic close up: vehicles driving from the importer to the imported settlement, a few seconds of it. */
async function trafficGif(browser: Browser, mockBase: string) {
  const page = await newPage(browser);
  const frames: Frame[] = [];
  await page.goto(`${mockBase}/#/map-3d?scenario=large`);
  await page.locator(".map3d[data-ready='true'][data-style='settlements']").waitFor({ timeout: 30_000 });
  await page.getByTestId("filters-toggle").click();
  await page.locator(".map3d-legend-row").filter({ hasText: "core" }).first().click();
  if ((await page.getByRole("complementary", { name: "Filters" }).count()) > 0) {
    await page.getByTestId("filters-toggle").click();
  }
  await page.mouse.move(2, 2);
  await sleep(1500);
  for (let i = 0; i < 36; i++) {
    frames.push({ png: await page.screenshot(), delay: 110 });
    await sleep(60);
  }
  await page.context().close();
  await writeGif(browser, frames, "settlements-traffic.gif");
}

async function writeGif(browser: Browser, frames: Frame[], name: string) {
  // Downscale in a helper page and read the RGBA back as base64.
  const helper = await (await browser.newContext()).newPage();
  const encoder = gifenc.GIFEncoder();
  const cache = new Map<Buffer, Uint8ClampedArray>();
  for (const f of frames) {
    let rgba = cache.get(f.png);
    if (!rgba) {
      const b64 = await helper.evaluate(
        async ({ data, w, h }) => {
          const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
          const c = new OffscreenCanvas(w, h);
          const g = c.getContext("2d") as OffscreenCanvasRenderingContext2D;
          g.imageSmoothingQuality = "high";
          g.drawImage(bmp, 0, 0, w, h);
          const px = g.getImageData(0, 0, w, h).data;
          let s = "";
          for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000));
          return btoa(s);
        },
        { data: f.png.toString("base64"), w: GIF_W, h: GIF_H },
      );
      rgba = new Uint8ClampedArray(Buffer.from(b64, "base64"));
      cache.set(f.png, rgba);
    }
    const palette = gifenc.quantize(rgba, 256, { format: "rgb444" });
    const index = gifenc.applyPalette(rgba, palette, "rgb444");
    encoder.writeFrame(index, GIF_W, GIF_H, { palette, delay: f.delay });
  }
  encoder.finish();
  await helper.context().close();
  mkdirSync(out, { recursive: true });
  const file = join(out, name);
  writeFileSync(file, encoder.bytes());
  const mb = statSync(file).size / 1048576;
  const secs = frames.reduce((s, f) => s + f.delay, 0) / 1000;
  console.log(`${name} ${mb.toFixed(2)} MB, ${frames.length} frames, ${secs.toFixed(1)} s`);
  if (mb > 6) throw new Error(`${name} is over 6 MB`);
}

async function main() {
  if (!existsSync(cliJs)) throw new Error("plugin/dist/cli.js is missing: run `pnpm build` first");
  const port = Number(process.env.MOCK_PORT ?? 4431);
  const mock = await startMock(port);
  const mockBase = `${MAP}:${port}`;
  const browser = await launch();
  try {
    await stills(browser, mockBase);
    await fixtureStills(browser);
    if (want("gif")) {
      await gif(browser, mockBase);
      await trafficGif(browser, mockBase);
    }
  } finally {
    await browser.close();
    if (mock.pid) process.kill(-mock.pid, "SIGTERM");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
