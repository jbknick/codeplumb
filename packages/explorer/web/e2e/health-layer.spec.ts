import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const cliJs = join(repoRoot, "plugin/dist/cli.js");
const shots = join(repoRoot, "test-results/health-layer");
const CHANGED = "packages/ui/src/button.tsx";

// "Color by" on the project map against the real server: `fixtures/pnpm-turbo` as a git repo, indexed with
// `codeplumb init` and served by `codeplumb map --no-open`. Needs `pnpm build` first.
test.describe.configure({ mode: "serial" });
test.use({ contextOptions: { reducedMotion: "reduce" } });

let tmp = "";
let repo = "";
let server: ChildProcess | undefined;
let url = "";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  if (!existsSync(cliJs)) throw new Error("plugin/dist/cli.js is missing: run `pnpm build` first");
  tmp = mkdtempSync(join(tmpdir(), "codeplumb-health-e2e-"));
  repo = join(tmp, "pnpm-turbo");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(tmp, "home"),
    CLAUDE_PLUGIN_DATA: join(tmp, "data"),
  };
  execFileSync("pnpm", ["exec", "tsx", "scripts/fixture-repo.ts", "pnpm-turbo", repo], {
    cwd: repoRoot,
    stdio: "ignore",
  });
  execFileSync("node", [cliJs, "init"], { cwd: repo, env, stdio: "ignore", timeout: 100_000 });
  server = spawn("node", [cliJs, "map", "--no-open", "--port", "47823"], {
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

const select = (page: Page) => page.getByLabel("Color by");
const legend = (page: Page) => page.getByRole("complementary", { name: "Duplication legend" });
const badges = (page: Page) => page.locator(".health-badge-at");
/** The visible pill; its list item is a zero-size anchor the canvas places. */
const pills = (page: Page) => page.locator(".health-badge");

async function openMap(page: Page, hash = "#/project-map") {
  await page.goto(url);
  await page.goto(`${new URL(url).origin}/${hash}`);
  await expect(page.locator(".gc-sigma[data-ready=true]")).toBeVisible({ timeout: 30_000 });
}

async function openFilters(page: Page) {
  if (!(await select(page).isVisible())) await page.getByTestId("filters-toggle").click();
}

test("colors the workspaces, lists the numbers and keeps the choice in the URL", async ({ page }) => {
  await openMap(page);
  await openFilters(page);
  await expect(badges(page)).toHaveCount(0);
  await page.screenshot({ path: join(shots, "off.png") });

  // `selectOption` does not move the focus, as a person's click would.
  await select(page).focus();
  await select(page).selectOption({ label: "Duplication" });
  await expect(legend(page).getByRole("listitem")).toHaveCount(5);
  await expect(pills(page).first()).toBeVisible();
  await expect(pills(page).first()).toHaveText(/, duplication [\d.]+%$/);
  await expect(select(page)).toBeFocused();
  await page.screenshot({ path: join(shots, "shaded.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(pills(page).first()).toBeVisible();
  // The controls' colors have their own short transition.
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(shots, "shaded-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });

  // Select the first badge's workspace by clicking its title, left of the badge.
  const box = await badges(page).first().locator(".health-badge").boundingBox();
  const workspace = await badges(page).first().getAttribute("data-area");
  if (!box || !workspace) throw new Error("no badge");
  const name = workspace.replace(/^ws:/, "");
  await page
    .locator(".filter-sheet")
    .getByRole("button", { name: new RegExp(`^${name.split("/").pop()}`) })
    .click();
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await expect(inspector.getByText("dup_rate", { exact: true })).toBeVisible();
  await page.screenshot({ path: join(shots, "selected.png") });
  await page.getByRole("button", { name: "Close inspector" }).click();

  await openFilters(page);
  await select(page).selectOption({ label: "None" });
  await expect(page.getByRole("complementary", { name: /legend/ })).toHaveCount(0);
  await expect(badges(page)).toHaveCount(0);

  await openMap(page, "#/project-map?health=dup_rate");
  await page.reload();
  await expect(select(page)).toHaveValue("dup_rate");
  await expect(legend(page)).toBeVisible();
});

test("is reachable and changed from the keyboard", async ({ page }) => {
  await openMap(page);
  await openFilters(page);
  await page.getByTestId("filters-sheet").getByRole("button", { name: "Close filters" }).focus();
  await page.keyboard.press("Tab");
  await expect(select(page)).toBeFocused();
  // Arrow keys on Windows and Linux change a closed select; macOS opens its list, so type the option's first letter.
  await page.keyboard.press(process.platform === "darwin" ? "d" : "ArrowDown");
  await expect(select(page)).toHaveValue("dup_rate");
  await expect(legend(page)).toBeVisible();
  await expect(select(page)).toBeFocused();
});

test("shows the loading and error states and recovers", async ({ page }) => {
  await openMap(page);
  await openFilters(page);
  let release = () => {};
  const held = new Promise<void>((ok) => {
    release = ok;
  });
  await page.route("**/api/health", async (route) => {
    await held;
    await route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"Internal error"}' });
  });
  await select(page).selectOption({ label: "Duplication" });
  await expect(select(page)).toHaveAttribute("aria-disabled", "true");
  await page.screenshot({ path: join(shots, "loading.png") });
  release();
  await expect(page.getByRole("alert")).toContainText("Health numbers could not be read.");
  await expect(select(page)).toHaveValue("none");
  await page.screenshot({ path: join(shots, "error.png") });
  await page.unroute("**/api/health");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(legend(page)).toBeVisible();
});

test("shows no legend and no badges over a review layer", async ({ page }) => {
  await openMap(page, "#/project-map?health=dup_rate");
  await expect(legend(page)).toBeVisible();
  appendFileSync(join(repo, CHANGED), "\nexport const reviewMe = () => 1;\n");
  execFileSync(
    "git",
    ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "commit", "-qam", "change"],
    { cwd: repo },
  );
  await page.goto(`${new URL(url).origin}/#/review?range=HEAD~1...HEAD&health=dup_rate`);
  await expect(page.locator("[data-testid=review-canvas][data-ready=true]")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("review-totals")).toBeVisible();
  await expect(page.getByText(/Laying out/)).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByRole("complementary", { name: /legend/ })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Health values" })).toHaveCount(0);
  await page.screenshot({ path: join(shots, "review-no-legend.png") });
});

test.describe("with motion", () => {
  test.use({ contextOptions: { reducedMotion: "no-preference" } });

  test("ends with the legend and the badges visible", async ({ page }) => {
    await openMap(page);
    await openFilters(page);
    await select(page).selectOption({ label: "Duplication" });
    await expect(legend(page)).toHaveCSS("opacity", "1");
    await expect(badges(page).first()).toHaveCSS("opacity", "1");
  });
});
