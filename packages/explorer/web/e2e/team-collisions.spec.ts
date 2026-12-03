import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaths, seedTeamCache, teamCachePath } from "@codeplumb/core";
import { expect, type Locator, type Page, test } from "playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const cliJs = join(repoRoot, "plugin/dist/cli.js");
const changeSets = join(repoRoot, "fixtures/team-changesets/change-sets.json");
const results = join(repoRoot, "test-results/team-collisions");
const PORT = 47841;

// Collisions on the Team layer (and the own mark of a collision between two of one person's changes), on the real server: the pnpm-turbo fixture in a temp git repo (origin
// fixture/pnpm-turbo, so the ids match the committed change sets), indexed with `codeplumb init`, a team-cache.db seeded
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
  tmp = mkdtempSync(join(tmpdir(), "codeplumb-team-collisions-e2e-"));
  const repo = join(tmp, "pnpm-turbo");
  cpSync(join(repoRoot, "fixtures/pnpm-turbo"), repo, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(tmp, "home"),
    CLAUDE_PLUGIN_DATA: join(tmp, "data"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Codeplumb Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Codeplumb Test",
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
    server?.on("exit", (code) => fail(new Error(`codeplumb map exited with ${code}: ${err}`)));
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
    el.dispatchEvent(new CustomEvent("codeplumb:probe"));
    return JSON.parse((el as HTMLElement).dataset.probe ?? "{}") as {
      pins: { id: string; count: number; tier: string; x: number; y: number }[];
    };
  });
/** The pins by the tile they sit on (its file name) and their counts. */
const pinsByTile = async (page: Page) =>
  Object.fromEntries((await probe(page)).pins.map((p) => [p.id.split("/").at(-1), p.count]));

/** The pins of the fixture's five collisions, by tile. */
const PINS = { "slug.ts": 4, "queries.ts": 2, "useDebounce.ts": 1 };

/** The panel's row of a pull request or branch, by its head branch (the fixture's sessions share feat/slug-cache and never collide). */
const row = (page: Page, ref: string): Locator =>
  page
    .locator('[data-testid="team-entry"]:not([data-kind="session"])')
    .filter({ has: page.getByTestId("team-entry-ref").filter({ hasText: new RegExp(`^${ref}$`) }) });

async function openLayer(page: Page) {
  await page.goto(`${url}#/project-map?level=files`);
  await expect(map(page)).toBeVisible({ timeout: 30_000 });
  await toggle(page).click();
  await expect(page.getByTestId("team-panel")).toBeVisible();
  // Four pull requests and two branches, and the two sessions of ana (they never collide).
  await expect(page.getByTestId("team-entry")).toHaveCount(8);
}

test("the colliding rows carry a tier badge and the shared tiles a pin with a count", async ({ page }) => {
  mkdirSync(results, { recursive: true });
  await openLayer(page);
  const badge = (ref: string, name: string) => row(page, ref).locator(`[aria-label="${name}"]`);

  // The fixture's collisions: direct among slug-docs, slug-cache and slug-rename, potential on slug-cache and queries,
  // reachable on queries and sam's debounce delay.
  // The pairs of one owner (ana: slug-docs, slug-cache, queries) say so in the name; the pairs with sam's rename do not.
  await expect(
    badge("feat/slug-cache", "direct collision with feat/slug-docs, both changes are yours"),
  ).toHaveText("direct");
  await expect(badge("feat/slug-cache", "direct collision with feat/slug-rename")).toHaveText("direct");
  await expect(badge("feat/slug-rename", "direct collision with feat/slug-cache")).toHaveText("direct");
  await expect(badge("feat/slug-rename", "direct collision with feat/slug-docs")).toHaveText("direct");
  await expect(
    badge("feat/slug-cache", "potential collision with feat/queries, both changes are yours"),
  ).toHaveText("potential");
  await expect(
    badge("feat/queries", "potential collision with feat/slug-cache, both changes are yours"),
  ).toHaveText("potential");
  await expect(badge("feat/queries", "reachable collision with feat/debounce-delay")).toHaveText("reachable");
  await expect(badge("feat/debounce-delay", "reachable collision with feat/queries")).toHaveText("reachable");
  await expect(row(page, "feat/date-utc").getByTestId("collision-badge")).toHaveCount(0);
  // The other change's ref sits beside the badge, as text.
  await expect(row(page, "feat/slug-cache").locator(".team-with")).toHaveText([
    "feat/slug-docs",
    "feat/slug-rename",
    "feat/queries",
  ]);

  // slug.ts is the first changed tile of both sides of the three direct collisions and of slug-cache's side of the
  // potential one: four collisions; queries.ts is queries' side of the potential and of the reachable one; useDebounce.ts
  // is the debounce delay's side of the reachable one.
  await expect.poll(() => pinsByTile(page)).toEqual(PINS);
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
  await expect(section).toContainText("reachable with feat/debounce-delay by sam");
  // It is the first thing under the row, above the rings key.
  await expect(row(page, "feat/queries").locator(".team-detail > *").first()).toHaveAttribute(
    "data-testid",
    "team-collisions",
  );
  await expect(page.getByTestId("team-rings")).toBeVisible();
  // Picking takes no pin away: the same two pins stay (the pair's pulse once, which reduced motion removes).
  await expect.poll(() => pinsByTile(page)).toEqual(PINS);
  await shot(page, "selected");

  // A collision row picks the other change set.
  await section.getByRole("button", { name: /potential with feat\/slug-cache by ana/ }).click();
  await expect(row(page, "feat/slug-cache").locator(".team-entry-btn")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByTestId("team-collisions")).toContainText("direct with feat/slug-docs by ana");
  await expect(page.getByTestId("team-collisions")).toContainText("direct with feat/slug-rename by sam");
  await expect(page.getByTestId("team-collisions")).toContainText("potential with feat/queries by ana");
});

test("a change set with no collision says so", async ({ page }) => {
  await openLayer(page);
  await row(page, "feat/date-utc").locator(".team-entry-btn").click();
  await expect(page.getByTestId("team-collisions")).toContainText("No collisions with other open changes");
  await expect.poll(() => pinsByTile(page)).toEqual(PINS);
  await shot(page, "empty");
});

/** Presses Tab until `target` has focus (at most `max` presses). */
async function tabUntil(page: Page, target: Locator, max = 40) {
  for (let i = 0; i < max && !(await target.evaluate((el) => el === document.activeElement)); i++)
    await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
}

/** The tooltip of an own badge, wherever Base UI puts it (it is portalled to the page). */
// Only an open tooltip: tabbing past an earlier own badge leaves its tooltip closing (data-closed) for a moment.
const tooltip = (page: Page): Locator => page.locator('[data-slot="tooltip-content"][data-open]');

test("an own collision carries the user icon and its tooltip `Both changes are yours`; another owner's has neither", async ({
  page,
}) => {
  await openLayer(page);
  const cache = row(page, "feat/slug-cache");
  // An own badge is a native button (focusable, never inside the row's button); another owner's badge is an image.
  const own = cache.getByRole("button", {
    name: "direct collision with feat/slug-docs, both changes are yours",
  });
  const plain = cache.getByRole("img", { name: "direct collision with feat/slug-rename" });
  await expect(own).toHaveText("direct");
  // The icon is decorative, before the tier; the plain badge has none and cannot take focus.
  await expect(own.locator("svg")).toHaveCount(1);
  await expect(own.locator("svg")).toHaveAttribute("aria-hidden", "true");
  await expect(plain.locator("svg")).toHaveCount(0);
  await expect(plain).not.toHaveAttribute("tabindex", /.*/);
  // No badge sits inside the row's button.
  await expect(page.locator(".team-entry-btn [data-testid=collision-badge]")).toHaveCount(0);
  // slug-cache's other own pair (with queries) carries it too.
  await expect(
    cache
      .getByRole("button", { name: "potential collision with feat/queries, both changes are yours" })
      .locator("svg"),
  ).toHaveCount(1);

  await expect(tooltip(page)).toHaveCount(0);
  await plain.hover();
  await page.waitForTimeout(500);
  await expect(tooltip(page)).toHaveCount(0);

  // Hover: the tooltip reads the line, above the badge.
  await own.hover();
  await expect(tooltip(page)).toHaveText("Both changes are yours");
  const badgeBox = await own.boundingBox();
  const tipBox = await tooltip(page).boundingBox();
  expect(badgeBox && tipBox && tipBox.y + tipBox.height <= badgeBox.y + 1).toBe(true);
  await shot(page, "own-tooltip");
  // Leaving closes it.
  await page.mouse.move(5, 5);
  await expect(tooltip(page)).toHaveCount(0);
});

test("keyboard: Tab reaches the own badge, shows the same tooltip at once, and Escape closes it", async ({
  page,
}) => {
  await openLayer(page);
  const own = row(page, "feat/slug-cache").getByRole("button", {
    name: "direct collision with feat/slug-docs, both changes are yours",
  });
  // The panel has focus after the toggle; Tab walks to the badge.
  await tabUntil(page, own);
  await expect(tooltip(page)).toHaveText("Both changes are yours");
  await page.keyboard.press("Escape");
  await expect(tooltip(page)).toHaveCount(0);
});

test("reduced motion: the own tooltip appears with no transition", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openLayer(page);
  await tabUntil(
    page,
    row(page, "feat/slug-cache").getByRole("button", {
      name: "direct collision with feat/slug-docs, both changes are yours",
    }),
  );
  await expect(tooltip(page)).toBeVisible();
  expect(await tooltip(page).evaluate((el) => getComputedStyle(el).transitionDuration)).toBe("0s");
  await expect(tooltip(page)).toHaveCSS("opacity", "1");
});

test("keyboard only: reach the toggle, turn it on, move through the list, select with Enter, fold the list with Space", async ({
  page,
}) => {
  await page.goto(`${url}#/project-map?level=files`);
  await expect(map(page)).toBeVisible({ timeout: 30_000 });
  const tabTo = (target: Locator, max = 40) => tabUntil(page, target, max);
  // Tab from the top of the page to the layer's switch and turn it on with Space.
  await tabTo(toggle(page), 200);
  await page.keyboard.press("Space");
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("team-panel")).toBeFocused();

  // Through the list, to feat/queries, and select it with Enter.
  const queries = row(page, "feat/queries").locator(".team-entry-btn");
  await tabTo(queries);
  await page.keyboard.press("Enter");
  await expect(queries).toHaveAttribute("aria-pressed", "true");
  const section = page.getByTestId("team-collisions");
  await expect(section).toBeVisible();
  // The section's trigger is next in the tab order: Space folds the list away and again unfolds it.
  const trigger = section.getByRole("button", { name: /Collisions/ });
  await tabTo(trigger);
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Space");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(section).not.toContainText("potential with feat/slug-cache by ana");
  await page.keyboard.press("Space");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(section).toContainText("potential with feat/slug-cache by ana");
  // Enter on a collision row selects the other change set, and focus follows to its row.
  const collision = section.getByRole("button", { name: /potential with feat\/slug-cache by ana/ });
  await tabTo(collision);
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

/** The collision button of the picked change set's list, by the other change's head branch. */
const collisionRow = (page: Page, ref: string): Locator =>
  page
    .getByTestId("team-collisions")
    .getByRole("button", { name: new RegExp(`^(direct|potential|reachable)( via hub)? with ${ref} by`) });

test("land first: under a potential collision the inspector says which change lands first and why; a reachable one has no line", async ({
  page,
}) => {
  await openLayer(page);
  await row(page, "feat/queries").locator(".team-entry-btn").click();
  const section = page.getByTestId("team-collisions");
  await expect(section).toBeVisible();

  // queries changes listPosts, which slug-cache's radius holds, so slug-cache is upstream and lands first.
  const potential = collisionRow(page, "feat/slug-cache");
  const line = potential.getByTestId("land-first");
  await expect(line).toBeVisible();
  await expect(line).toContainText("Land first: ana's feat/slug-cache");
  await expect(line.locator("code")).toHaveText("feat/slug-cache");
  // The reason is text, under the line: visible, the line's title and a hidden suffix, and in the row's name.
  await expect(potential.getByTestId("land-first-reason")).toBeVisible();
  await expect(potential.getByTestId("land-first-reason")).toHaveText("it is upstream");
  await expect(line.locator(".sr-only")).toHaveText(", it is upstream");
  await expect(potential.locator(".team-coll-land")).toHaveAttribute("title", "it is upstream");
  await expect(potential).toHaveAttribute(
    "aria-label",
    /Land first: ana's feat\/slug-cache, it is upstream$/,
  );
  // The arrow is decoration.
  await expect(potential.locator(".team-coll-land svg")).toHaveAttribute("aria-hidden", "true");

  // The reachable collision with sam's debounce delay is too weak to advise on.
  const reachable = collisionRow(page, "feat/debounce-delay");
  await expect(reachable).toContainText("Shared: useDebounce");
  await expect(reachable.getByTestId("land-first")).toHaveCount(0);
  await expect(reachable).not.toContainText("Land first");
  await expect(section.getByTestId("land-first")).toHaveCount(1);
  await shot(page, "land-first");

  // From the other side of the pair the same change is named: slug-cache's own list says queries is not first.
  await potential.click();
  await expect(row(page, "feat/slug-cache").locator(".team-entry-btn")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  const lines = page.getByTestId("team-collisions").getByTestId("land-first");
  await expect(lines).toHaveCount(3);
  await expect(lines.nth(0)).toContainText("Land first: ana's feat/slug-docs");
  await expect(lines.nth(1)).toContainText("Land first: sam's feat/slug-rename");
  await expect(lines.nth(2)).toContainText("Land first: ana's feat/slug-cache");
  await expect(page.getByTestId("team-collisions").getByTestId("land-first-reason")).toHaveText([
    "smaller blast radius",
    "smaller blast radius",
    "it is upstream",
  ]);
  // No mention of the change that does not land first.
  await expect(page.getByTestId("team-collisions")).not.toContainText("Land first: ana's feat/queries");
});

test("land first, keyboard only: fold the list with Space and open it again, then read the line with its collision", async ({
  page,
}) => {
  await openLayer(page);
  const queries = row(page, "feat/queries").locator(".team-entry-btn");
  await tabUntil(page, queries);
  await page.keyboard.press("Enter");
  const section = page.getByTestId("team-collisions");
  await expect(section).toBeVisible();
  const trigger = section.getByRole("button", { name: /Collisions/ });
  await tabUntil(page, trigger);
  await page.keyboard.press("Space");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(section.getByTestId("land-first")).toHaveCount(0);
  // Space expands the list again and the line is there with its row.
  await page.keyboard.press("Space");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const collision = collisionRow(page, "feat/slug-cache");
  await expect(collision.getByTestId("land-first")).toContainText("Land first: ana's feat/slug-cache");
  await expect(collision.getByTestId("land-first-reason")).toHaveText("it is upstream");
  // The collision row is the next stop and its name carries the advice and the reason.
  await tabUntil(page, collision);
  await expect(collision).toHaveAttribute("aria-label", /Land first: ana's feat\/slug-cache, it is upstream/);
  // The row after it, the reachable one, has no line.
  await page.keyboard.press("Tab");
  await expect(collisionRow(page, "feat/debounce-delay")).toBeFocused();
  await expect(collisionRow(page, "feat/debounce-delay")).not.toContainText("Land first");
});

test("land first, reduced motion: the line has no transition and is fully shown at once", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openLayer(page);
  await row(page, "feat/queries").locator(".team-entry-btn").click();
  const land = page.locator(".team-coll-land");
  await expect(land).toHaveCount(1);
  // Opacity is already 1 on the first look (no fade is left to wait for), and nothing is set to transition.
  await expect(land).toHaveCSS("opacity", "1");
  expect(await land.evaluate((el) => getComputedStyle(el).transitionDuration)).toBe("0s");
  expect(await land.evaluate((el) => getComputedStyle(el).transform)).toBe("none");
  await expect(land.getByTestId("land-first-reason")).toBeVisible();
});
