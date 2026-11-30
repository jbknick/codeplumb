import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaths, seedTeamCache, teamCachePath } from "@gantry/core";
import { expect, type Locator, type Page, test } from "playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const cliJs = join(repoRoot, "plugin/dist/cli.js");
const changeSets = join(repoRoot, "fixtures/team-changesets/change-sets.json");
const results = join(repoRoot, "test-results/team-collisions");
const PORT = 47841;

// Collisions on the Team layer, on the real server: the pnpm-turbo fixture in a temp git repo (origin
// fixture/pnpm-turbo, so the ids match the committed change sets), indexed with `gantry init`, a team-cache.db seeded
// from the fixture file, and no team server anywhere. Motion is forced off. Needs `pnpm build` first.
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

test.beforeAll(async () => {
  test.setTimeout(120_000);
  if (!existsSync(cliJs)) throw new Error("plugin/dist/cli.js is missing: run `pnpm build` first");
  tmp = mkdtempSync(join(tmpdir(), "gantry-team-collisions-e2e-"));
  const repo = join(tmp, "pnpm-turbo");
  cpSync(join(repoRoot, "fixtures/pnpm-turbo"), repo, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(tmp, "home"),
    CLAUDE_PLUGIN_DATA: join(tmp, "data"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Gantry Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Gantry Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "ignore" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/fixture/pnpm-turbo.git");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  execFileSync("node", [cliJs, "init"], { cwd: repo, env, stdio: "ignore", timeout: 100_000 });
  seedTeamCache(teamCachePath(resolvePaths(repo, env)), changeSets);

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
    server?.on("exit", (code) => fail(new Error(`gantry map exited with ${code}: ${err}`)));
  });
});

test.afterAll(() => {
  server?.kill("SIGINT");
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

// A light and a dark picture of the same state (fixture data only; motion is already forced off for the file).
async function shot(page: Page, name: string) {
  mkdirSync(results, { recursive: true });
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    // Colors of the kit's controls ease over 150 ms: let them settle before the picture is taken.
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(results, `${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
}

const toggle = (page: Page) => page.getByTestId("team-toggle");
const map = (page: Page) => page.locator(".gc-sigma[data-ready=true]");
const probe = (page: Page) =>
  map(page).evaluate((el) => {
    el.dispatchEvent(new CustomEvent("gantry:probe"));
    return JSON.parse((el as HTMLElement).dataset.probe ?? "{}") as {
      pins: { id: string; count: number; tier: string; x: number; y: number }[];
    };
  });
/** The pins by the tile they sit on (its file name) and their counts. */
const pinsByTile = async (page: Page) =>
  Object.fromEntries((await probe(page)).pins.map((p) => [p.id.split("/").at(-1), p.count]));

/** The panel's row of a change set, by its head branch. */
const row = (page: Page, ref: string): Locator =>
  page.getByTestId("team-entry").filter({
    has: page.getByTestId("team-entry-ref").filter({ hasText: new RegExp(`^${ref}$`) }),
  });

async function openLayer(page: Page) {
  await page.goto(`${url}#/project-map?level=files`);
  await expect(map(page)).toBeVisible({ timeout: 30_000 });
  await toggle(page).click();
  await expect(page.getByTestId("team-panel")).toBeVisible();
  await expect(page.getByTestId("team-entry")).toHaveCount(4);
}

test("the colliding rows carry a tier badge and the shared tiles a pin with a count", async ({ page }) => {
  mkdirSync(results, { recursive: true });
  await openLayer(page);
  const badge = (ref: string, name: string) => row(page, ref).locator(`[aria-label="${name}"]`);

  // The fixture's two collisions: direct on slug-cache and slug-rename, potential on slug-cache and queries.
  await expect(badge("feat/slug-cache", "direct collision with feat/slug-rename")).toHaveText("direct");
  await expect(badge("feat/slug-rename", "direct collision with feat/slug-cache")).toHaveText("direct");
  await expect(badge("feat/slug-cache", "potential collision with feat/queries")).toHaveText("potential");
  await expect(badge("feat/queries", "potential collision with feat/slug-cache")).toHaveText("potential");
  await expect(row(page, "feat/date-utc").getByTestId("collision-badge")).toHaveCount(0);
  // The other change's ref sits beside the badge, as text.
  await expect(row(page, "feat/slug-cache").locator(".team-with")).toHaveText([
    "feat/slug-rename",
    "feat/queries",
  ]);

  // slug.ts is the first changed tile of both collisions' slug-cache side (and the rename's): two collisions; queries.ts one.
  await expect.poll(() => pinsByTile(page)).toEqual({ "slug.ts": 2, "queries.ts": 1 });
  await shot(page, "default");
});

test("selecting feat/queries lists its collision in the inspector, first, with its pair of pins", async ({
  page,
}) => {
  await openLayer(page);
  await row(page, "feat/queries").locator(".team-entry-btn").click();
  const section = page.getByTestId("team-collisions");
  await expect(section).toBeVisible();
  await expect(section.getByRole("heading", { name: /Collisions/ })).toBeVisible();
  await expect(section).toContainText("potential with feat/slug-cache by ana");
  await expect(section).toContainText("Shared: listPosts");
  // It is the first thing under the row, above the rings key.
  await expect(row(page, "feat/queries").locator(".team-detail > *").first()).toHaveAttribute(
    "data-testid",
    "team-collisions",
  );
  await expect(page.getByTestId("team-rings")).toBeVisible();
  // Picking takes no pin away: the same two pins stay (the pair's pulse once, which reduced motion removes).
  await expect.poll(() => pinsByTile(page)).toEqual({ "slug.ts": 2, "queries.ts": 1 });
  await shot(page, "selected");

  // A collision row picks the other change set.
  await section.getByRole("button", { name: /potential with feat\/slug-cache by ana/ }).click();
  await expect(row(page, "feat/slug-cache").locator(".team-entry-btn")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByTestId("team-collisions")).toContainText("direct with feat/slug-rename by sam");
  await expect(page.getByTestId("team-collisions")).toContainText("potential with feat/queries by ana");
});

test("a change set with no collision says so", async ({ page }) => {
  await openLayer(page);
  await row(page, "feat/date-utc").locator(".team-entry-btn").click();
  await expect(page.getByTestId("team-collisions")).toContainText("No collisions with other open changes");
  await expect.poll(() => pinsByTile(page)).toEqual({ "slug.ts": 2, "queries.ts": 1 });
  await shot(page, "empty");
});

test("keyboard only: reach the toggle, turn it on, move through the list, select with Enter, fold the list with Space", async ({
  page,
}) => {
  await page.goto(`${url}#/project-map?level=files`);
  await expect(map(page)).toBeVisible({ timeout: 30_000 });
  const tabUntil = async (target: Locator, max = 40) => {
    for (let i = 0; i < max && !(await target.evaluate((el) => el === document.activeElement)); i++)
      await page.keyboard.press("Tab");
    await expect(target).toBeFocused();
  };
  // Tab from the top of the page to the layer's switch and turn it on with Space.
  await tabUntil(toggle(page), 200);
  await page.keyboard.press("Space");
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("team-panel")).toBeFocused();

  // Through the list, to feat/queries, and select it with Enter.
  const queries = row(page, "feat/queries").locator(".team-entry-btn");
  await tabUntil(queries);
  await page.keyboard.press("Enter");
  await expect(queries).toHaveAttribute("aria-pressed", "true");
  const section = page.getByTestId("team-collisions");
  await expect(section).toBeVisible();
  // The section's trigger is next in the tab order: Space folds the list away and again unfolds it.
  const trigger = section.getByRole("button", { name: /Collisions/ });
  await tabUntil(trigger);
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Space");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(section).not.toContainText("potential with feat/slug-cache by ana");
  await page.keyboard.press("Space");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(section).toContainText("potential with feat/slug-cache by ana");
  // Enter on a collision row selects the other change set, and focus follows to its row.
  const collision = section.getByRole("button", { name: /potential with feat\/slug-cache by ana/ });
  await tabUntil(collision);
  await page.keyboard.press("Enter");
  const cache = row(page, "feat/slug-cache").locator(".team-entry-btn");
  await expect(cache).toHaveAttribute("aria-pressed", "true");
  await expect(cache).toBeFocused();
});

test("reduced motion: the badges and the list have no transition", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openLayer(page);
  const durations = await page
    .getByTestId("collision-badge")
    .evaluateAll((els) => els.map((el) => getComputedStyle(el).transitionDuration));
  expect(durations.length).toBeGreaterThan(0);
  for (const d of durations) expect(d).toBe("0s");
  await row(page, "feat/queries").locator(".team-entry-btn").click();
  const panel = page.locator(".team-coll-panel");
  await expect(panel).toBeVisible();
  expect(await panel.evaluate((el) => getComputedStyle(el).transitionDuration)).toBe("0s");
  // Opacity only: no scale is left on a badge once it has appeared, and nothing pulses.
  await expect(page.getByTestId("collision-badge").first()).toHaveCSS("opacity", "1");
});
