import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A small repository: the routes of a Hono app in one file, their named handlers in another, committed on `main`. */
export interface RoutesFixture {
  dir: string;
  git: (args: string[]) => string;
  write(rel: string, text: string): void;
  cleanup(): void;
}

export const ROUTES = [
  'import { Hono } from "hono";',
  'import { getPost, listUsers } from "./handlers";',
  'import { requireAdmin } from "./auth";',
  "",
  "export const app = new Hono();",
  "",
  "// Posts",
  'app.get("/posts/:id", getPost);',
  "",
  'app.get("/users", listUsers);',
  "",
  'export const note = "x";',
  "",
].join("\n");

export const HANDLERS = [
  "export function getPost(c: { json(v: unknown): unknown; req: { param(k: string): string } }) {",
  '  return c.json({ id: c.req.param("id") });',
  "}",
  "",
  "export function listUsers(c: { json(v: unknown): unknown }) {",
  "  return c.json([]);",
  "}",
  "",
].join("\n");

export const AUTH = "export const requireAdmin = (_c: unknown, next: () => unknown) => next();\n";

const IDENTITY = {
  GIT_AUTHOR_NAME: "CodePlumb Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "CodePlumb Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

export function materializeRoutesFixture(): RoutesFixture {
  const parent = mkdtempSync(join(tmpdir(), "codeplumb-routes-"));
  const dir = join(parent, "routes-app");
  mkdirSync(dir);
  const git = (args: string[]): string =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...IDENTITY },
    });
  const write = (rel: string, text: string): void => writeFileSync(join(dir, rel), text);
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "CodePlumb Fixture"]);
  git(["config", "user.email", "fixture@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["remote", "add", "origin", "https://github.com/fixture/routes-app.git"]);
  write("package.json", '{ "name": "routes-app", "private": true, "dependencies": { "hono": "^4.6.0" } }\n');
  write("routes.ts", ROUTES);
  write("handlers.ts", HANDLERS);
  write("auth.ts", AUTH);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "base"]);
  return { dir, git, write, cleanup: () => rmSync(parent, { recursive: true, force: true }) };
}
