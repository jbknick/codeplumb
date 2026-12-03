import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaths, seedTeamCache, teamCachePath } from "@codeplumb/core";
import { expect, type Locator, type Page, test } from "playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const cliJs = join(repoRoot, "plugin/dist/cli.js");
const changeSets = join(repoRoot, "fixtures/team-changesets/change-sets.json");
const results = join(repoRoot, "test-results/team-sessions");
const PORT = 47842;
const EMPTY_TEXT = "No active sessions. A developer turns them on with team.upload.working on their machine.";

// Agent sessions on the Team layer, on the real server: the pnpm-turbo fixture in a temp git repo (origin
// fixture/pnpm-turbo, so the ids match the committed change sets), indexed with `codeplumb init`, a team-cache.db seeded
// from the fixture file (two sessions of ana, updated 5 and 45 minutes before the pull), and no team server anywhere.
// Motion is forced off. Needs `pnpm build` first.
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
let cacheFile = "";
let env: NodeJS.ProcessEnv = {};
let repo = "";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  if (!existsSync(cliJs)) throw new Error("plugin/dist/cli.js is missing: run `pnpm build` first");
  tmp = mkdtempSync(join(tmpdir(), "codeplumb-team-sessions-e2e-"));
  repo = join(tmp, "pnpm-turbo");
  cpSync(join(repoRoot, "fixtures/pnpm-turbo"), repo, { recursive: true });
  env = {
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
  cacheFile = teamCachePath(resolvePaths(repo, env));
  seedTeamCache(cacheFile, changeSets);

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
      review: {
        changed: { id: string }[];
        drawn: { dashed?: string[]; dashedAlpha?: number } | null;
      } | null;
    };
  });
const dashed = async (page: Page) => (await probe(page)).review?.drawn?.dashed ?? [];
/** The tiles' file names. */
const fileNames = (ids: string[]) => ids.map((id) => id.split("/").at(-1)).sort();

const entries = (page: Page) => page.getByTestId("team-entry");
/** The rows that are not an agent session. */
const pushed = (page: Page) => page.locator('[data-testid="team-entry"]:not([data-kind="session"])');
/** The values of one `data-*` attribute over every row, in order. */
const attrs = (page: Page, name: string) =>
  entries(page).evaluateAll((els, key) => els.map((el) => el.getAttribute(key)), name);
const show = (page: Page, name: string) => page.getByRole("tab", { name, exact: true });
const person = (page: Page, name: string) =>
  page.getByRole("group", { name: "People" }).getByRole("checkbox", { name });
/** The row of the session whose age text is exactly `age` (`5 min ago` is not the row of `45 min ago · idle`). */
const sessionRow = (page: Page, age: string): Locator =>
  entries(page).filter({
    has: page
      .getByTestId("team-entry-age")
      .filter({ hasText: new RegExp(`^${age.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }),
  });

async function openLayer(page: Page) {
  await page.goto(`${url}#/project-map?level=files`);
  await expect(map(page)).toBeVisible({ timeout: 30_000 });
  await toggle(page).click();
  await expect(page.getByTestId("team-panel")).toBeVisible();
  await expect(entries(page)).toHaveCount(8);
}

/** Presses Tab until `target` has focus (at most `max` presses). */
async function tabUntil(page: Page, target: Locator, max = 40) {
  for (let i = 0; i < max && !(await target.evaluate((el) => el === document.activeElement)); i++)
    await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
}

test("All lists pull requests, branches and sessions together; each row says which it is", async ({
  page,
}) => {
  await openLayer(page);
  const tabs = page.getByRole("tablist", { name: "Show" });
  await expect(tabs.getByRole("tab")).toHaveText(["All", "Pull requests", "Branches", "Sessions"]);
  await expect(show(page, "All")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("team-kind")).toHaveText([
    "branch",
    "branch",
    "pull request",
    "pull request",
    "pull request",
    "pull request",
    "session",
    "session",
  ]);
  // A session row names its owner, branch, changed nodes and age, as text.
  await expect(sessionRow(page, "5 min ago")).toContainText("ana · 3 nodes · 5 min ago");
  await expect(sessionRow(page, "45 min ago · idle")).toContainText("ana · 2 nodes · 45 min ago · idle");
  // Nothing is outlined until a session is picked.
  expect(await dashed(page)).toEqual([]);
  await shot(page, "all");
});

test("Sessions shows the two sessions, `5 min ago` and `45 min ago · idle`, the second muted", async ({
  page,
}) => {
  await openLayer(page);
  await show(page, "Sessions").click();
  await expect(entries(page)).toHaveCount(2);
  expect(await attrs(page, "data-kind")).toEqual(["session", "session"]);
  await expect(page.getByTestId("team-entry-age")).toHaveText(["5 min ago", "45 min ago · idle"]);
  // Idle is in the words and in the style: the muted row has the lower opacity.
  const head = (row: Locator) => row.locator(".team-entry-head");
  await expect(head(entries(page).nth(1))).toHaveAttribute("data-idle", "true");
  await expect(head(entries(page).nth(0))).not.toHaveAttribute("data-idle", /.*/);
  const opacity = (row: Locator) => head(row).evaluate((el) => Number(getComputedStyle(el).opacity));
  expect(await opacity(entries(page).nth(0))).toBe(1);
  expect(await opacity(entries(page).nth(1))).toBeLessThan(await opacity(entries(page).nth(0)));
  await expect(page.getByRole("region", { name: "Open changes" }).getByRole("heading")).toContainText("2");
  await shot(page, "sessions");
});

test("the same cache gives the same ages whenever the page is opened", async ({ page }) => {
  await openLayer(page);
  await show(page, "Sessions").click();
  await expect(page.getByTestId("team-entry-age")).toHaveText(["5 min ago", "45 min ago · idle"]);
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(map(page)).toBeVisible({ timeout: 30_000 });
  await toggle(page).click();
  await show(page, "Sessions").click();
  await expect(page.getByTestId("team-entry-age")).toHaveText(["5 min ago", "45 min ago · idle"]);
});

test("Pull requests and Branches show none of the sessions; Sessions with a person shows only theirs", async ({
  page,
}) => {
  await openLayer(page);
  await show(page, "Pull requests").click();
  await expect(entries(page)).toHaveCount(4);
  await expect(pushed(page)).toHaveCount(4);
  await show(page, "Branches").click();
  await expect(entries(page)).toHaveCount(2);
  await expect(pushed(page)).toHaveCount(2);

  // Sessions and ana: her two sessions.
  await show(page, "Sessions").click();
  await person(page, "ana").click();
  await expect(entries(page)).toHaveCount(2);
  expect(await attrs(page, "data-owner")).toEqual(["ana", "ana"]);
  expect(await attrs(page, "data-kind")).toEqual(["session", "session"]);
  // The filters combine: Pull requests and ana is her two pull requests, no session.
  await show(page, "Pull requests").click();
  await expect(entries(page)).toHaveCount(2);
  await expect(pushed(page)).toHaveCount(2);
  expect(await attrs(page, "data-owner")).toEqual(["ana", "ana"]);
  // Sessions and sam, who has none: nothing matches, and it is not the "no sessions" state (there are sessions).
  await show(page, "Sessions").click();
  await person(page, "ana").click();
  await person(page, "sam").click();
  await expect(entries(page)).toHaveCount(0);
  await expect(page.getByText("No open changes match the filters")).toBeVisible();
  await expect(page.getByTestId("team-empty-sessions")).toHaveCount(0);
  // Both filters are announced on the list.
  await expect(page.getByRole("region", { name: "Open changes" })).toHaveAccessibleDescription(
    "Filters: show Sessions; people sam.",
  );
});

test("selecting the first session outlines its changed tiles with dashes, and draws its rings and legend", async ({
  page,
}) => {
  await openLayer(page);
  await show(page, "Sessions").click();
  const first = sessionRow(page, "5 min ago");
  await first.locator(".team-entry-btn").click();
  await expect(first.locator(".team-entry-btn")).toHaveAttribute("aria-pressed", "true");
  // The fixture's session changes parseTimestamp (time.ts), getPost and createPost (queries.ts): two tiles at the
  // Files level, each with the dashed outline; the pushed work of a pull request keeps the solid one.
  await expect.poll(async () => fileNames(await dashed(page))).toEqual(["queries.ts", "time.ts"]);
  const changed = (await probe(page)).review?.changed.map((c) => c.id.split("/").at(-1)) ?? [];
  expect(changed).toEqual(expect.arrayContaining(["time.ts", "queries.ts"]));
  await expect(page.getByTestId("team-rings")).toBeVisible();
  await expect(page.getByTestId("review-legend")).toContainText("Dashed: a session, not pushed");
  const nodes = page.getByTestId("team-nodes");
  await expect(nodes.getByRole("button", { name: /parseTimestamp/ })).toBeVisible();
  await expect(nodes.getByRole("button", { name: /getPost/ })).toBeVisible();
  await expect(nodes.getByRole("button", { name: /createPost/ })).toBeVisible();
  await shot(page, "selected");

  // A pull request is outlined with no dashes and its legend has no dashed row.
  await show(page, "Pull requests").click();
  await entries(page).filter({ hasText: "#145" }).locator(".team-entry-btn").click();
  await expect.poll(async () => (await probe(page)).review?.changed.length ?? 0).toBeGreaterThan(0);
  expect(await dashed(page)).toEqual([]);
  await expect(page.getByTestId("review-legend")).not.toContainText("Dashed");
});

test("a session has no collision with the pull request of its own branch", async ({ page }) => {
  await openLayer(page);
  await show(page, "Sessions").click();
  await sessionRow(page, "5 min ago").locator(".team-entry-btn").click();
  await expect(page.getByTestId("team-collisions")).toContainText("No collisions with other open changes");
  await expect(page.getByTestId("collision-badge")).toHaveCount(0);
});

test("keyboard only: reach the Show filter, move with the arrow keys, select a session row with Enter", async ({
  page,
}) => {
  await openLayer(page);
  // The panel has focus after the toggle; Tab walks to the filter (one stop: the chosen option).
  await tabUntil(page, show(page, "All"));
  await page.keyboard.press("ArrowRight");
  await expect(show(page, "Pull requests")).toBeFocused();
  await expect(show(page, "Pull requests")).toHaveAttribute("aria-selected", "true");
  await expect(entries(page)).toHaveCount(4);
  await page.keyboard.press("ArrowRight");
  await expect(show(page, "Branches")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(show(page, "Sessions")).toBeFocused();
  await expect(show(page, "Sessions")).toHaveAttribute("aria-selected", "true");
  await expect(entries(page)).toHaveCount(2);
  // The arrow keys go back as well.
  await page.keyboard.press("ArrowLeft");
  await expect(show(page, "Branches")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(show(page, "Sessions")).toBeFocused();

  // Tab on, through the people, to the first session's row; Enter selects it.
  const first = sessionRow(page, "5 min ago").locator(".team-entry-btn");
  await tabUntil(page, first);
  await page.keyboard.press("Enter");
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => fileNames(await dashed(page))).toEqual(["queries.ts", "time.ts"]);
  // A row's name carries its kind, owner, branch, age and `idle`.
  const second = sessionRow(page, "45 min ago · idle").locator(".team-entry-btn");
  await expect(second).toHaveText(/session/);
  await expect(second).toHaveText(/ana/);
  await expect(second).toHaveText(/feat\/slug-cache/);
  await expect(second).toHaveText(/45 min ago · idle/);
});

test("reduced motion: the rows, the filter and the outline have no transition", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openLayer(page);
  await show(page, "Sessions").click();
  await expect(entries(page)).toHaveCount(2);
  const styles = await entries(page)
    .locator(".team-entry-head")
    .evaluateAll((els) =>
      els.map((el) => {
        const c = getComputedStyle(el);
        return { transition: c.transitionDuration, animation: c.animationName, opacity: c.opacity };
      }),
    );
  // No transition and no animation, and the idle row is muted at once.
  expect(styles).toEqual([
    { transition: "0s", animation: "none", opacity: "1" },
    { transition: "0s", animation: "none", opacity: "0.72" },
  ]);
  const panel = page.getByTestId("team-panel");
  for (const el of [panel.locator('[data-slot="tabs-indicator"]'), panel.locator(".team-show-tab").first()])
    expect(await el.evaluate((node) => getComputedStyle(node).transitionDuration)).toBe("0s");
  // The outline is fully drawn on the first frame it exists in.
  await sessionRow(page, "5 min ago").locator(".team-entry-btn").click();
  await expect.poll(async () => (await dashed(page)).length).toBeGreaterThan(0);
  expect((await probe(page)).review?.drawn?.dashedAlpha).toBe(1);
});

test("with no session in the cache, Sessions says so and how a developer turns them on", async ({ page }) => {
  const noSessions = join(tmp, "no-sessions.json");
  const all = JSON.parse(readFileSync(changeSets, "utf8")) as { source: string }[];
  writeFileSync(noSessions, JSON.stringify(all.filter((c) => c.source !== "session")));
  seedTeamCache(cacheFile, noSessions);
  try {
    await page.goto(`${url}#/project-map?level=files`);
    await expect(map(page)).toBeVisible({ timeout: 30_000 });
    await toggle(page).click();
    await expect(entries(page)).toHaveCount(6);
    await show(page, "Sessions").click();
    await expect(entries(page)).toHaveCount(0);
    const empty = page.getByTestId("team-empty-sessions");
    await expect(empty).toBeVisible();
    await expect(empty).toHaveText(EMPTY_TEXT);
    await expect(empty.locator("code")).toHaveText("team.upload.working");
    await shot(page, "empty");
    // The other filters are not that state.
    await show(page, "Pull requests").click();
    await expect(entries(page)).toHaveCount(4);
    await expect(empty).toHaveCount(0);
  } finally {
    seedTeamCache(cacheFile, changeSets);
  }
});
