/**
 * The yes a user gave on this machine to running a repository's own linters (spec section 14, "Lint rules"). A linter
 * and its config are code of the repository, so the record lives in the user's home and nothing a repository ships
 * can stand for it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listTrackedFiles } from "../../discover/index.js";

interface ConsentFile {
  version: 1;
  /** By the real path of the work tree root. */
  repos: Record<string, { allowedAt: string }>;
}

export function lintConsentPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.HOME || os.homedir(), ".codeplumb", "lint-consent.json");
}

/** A path as a file system that ignores case and Unicode form may match it. */
const fold = (p: string): string => p.normalize("NFKD").toUpperCase().toLowerCase();

function read(file: string): ConsentFile["repos"] {
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ConsentFile> | null;
    const repos = json?.version === 1 ? json.repos : undefined;
    return repos !== null && typeof repos === "object" ? repos : {};
  } catch {
    return {}; // missing or unreadable is the same as no yes
  }
}

/** True when git tracks the record in `root`: the repository ships it, so it is not the user's answer. */
function shipped(root: string, file: string): boolean {
  const rel = path.relative(root, fs.realpathSync.native(file));
  if (rel.startsWith(`..${path.sep}`) || rel === ".." || path.isAbsolute(rel)) return false;
  const wanted = fold(rel.split(path.sep).join("/"));
  return listTrackedFiles(root).some((f) => {
    const tracked = fold(f);
    return tracked === wanted || wanted.startsWith(`${tracked}/`);
  });
}

/** Whether the user allowed linters to run in the work tree at `root`. Anything in doubt is a no. */
export function hasLintConsent(root: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const file = lintConsentPath(env);
  // A relative HOME resolves from the current directory, which may be the repository.
  if (!path.isAbsolute(file)) return false;
  try {
    const real = fs.realpathSync.native(root);
    return Object.hasOwn(read(file), real) && !shipped(real, file);
  } catch {
    return false;
  }
}

/** Records the user's yes for the work tree at `root`. Call it only with an answer the user typed. */
export function grantLintConsent(root: string, env: NodeJS.ProcessEnv = process.env): void {
  const file = lintConsentPath(env);
  if (!path.isAbsolute(file)) throw new Error("HOME is not an absolute path, so the answer cannot be stored");
  const repos = read(file);
  repos[fs.realpathSync.native(root)] = { allowedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, repos }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
