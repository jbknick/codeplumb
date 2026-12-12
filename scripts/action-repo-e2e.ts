// End-to-end check of the generated Marketplace tree (V3T-12), with no network and no GitHub: it generates the tree for
// the current version from the packed release in dist/, reads the two baked defaults from the generated action.yml, cuts
// the `Install CodePlumb` step's script from it and runs it with bash against file:// URLs of dist/. The tarball must
// match the baked checksum and be extracted. Run `pnpm build && pnpm release:pack` first, then
// `pnpm exec tsx scripts/action-repo-e2e.ts`. Last line: `action-repo e2e: defaults match dist/codeplumb-<v>.tgz`.
// A later `npm ci` failure for lack of network is printed and allowed; a checksum or input failure exits 1.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTree, writeTree } from "./action-repo";

const root = join(import.meta.dirname, "..");
const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
const work = mkdtempSync(join(tmpdir(), "codeplumb-action-repo-e2e-"));

function fail(message: string): never {
  console.error(`action-repo e2e: ${message}`);
  rmSync(work, { recursive: true, force: true });
  process.exit(1);
}

try {
  const tree = join(work, "tree");
  writeTree(root, version, tree);
  const problems = checkTree(tree);
  if (problems.length > 0) fail(problems.join("; "));
  const yml = readFileSync(join(tree, "action.yml"), "utf8");

  const defaultOf = (input: string): string => {
    const m = new RegExp(`^ {2}${input}:\\n(?: {4}.*\\n)*? {4}default: "([^"]*)"`, "m").exec(yml);
    if (!m) fail(`no default for ${input} in the generated action.yml`);
    return m[1] as string;
  };
  const wantVersion = defaultOf("version");
  const wantSha = defaultOf("sha256");
  const shaFile = readFileSync(join(root, "dist", `codeplumb-${version}.tgz.sha256`), "utf8").split(/\s+/)[0];
  if (wantVersion !== version) fail(`default version ${wantVersion} is not ${version}`);
  if (wantSha !== shaFile) fail(`default sha256 ${wantSha} is not the first field of the .sha256 file`);

  // The step's `run: |` script, without its indentation (as action/src/install-step.test.ts cuts it).
  const start = yml.indexOf("- name: Install CodePlumb");
  const run = yml.indexOf("run: |\n", start);
  const next = yml.indexOf("\n    - name:", run);
  const script = yml
    .slice(run + "run: |\n".length, next === -1 ? undefined : next)
    .split("\n")
    .map((l) => l.replace(/^ {8}/, ""))
    .join("\n");

  const temp = join(work, "runner");
  mkdirSync(temp, { recursive: true });
  const outFile = join(work, "output.txt");
  writeFileSync(outFile, "");
  const r = spawnSync("bash", ["-c", script], {
    env: {
      PATH: process.env.PATH ?? "",
      RUNNER_TEMP: temp,
      GITHUB_OUTPUT: outFile,
      CODEPLUMB_VERSION: wantVersion,
      CODEPLUMB_SHA256: wantSha,
      CODEPLUMB_RELEASE_BASE: `file://${join(root, "dist")}`,
    },
    encoding: "utf8",
  });
  const text = `${r.stdout}${r.stderr}`;
  if (text.trim()) console.log(text.trim());
  for (const bad of ["checksum mismatch", "version must", "sha256 must"]) {
    if (text.includes(bad)) fail(`the install step reported: ${bad}`);
  }
  if (!existsSync(join(temp, "codeplumb-install", "codeplumb", "package.json"))) {
    fail("the tarball was not extracted (no codeplumb/package.json)");
  }
  console.log(`action-repo e2e: defaults match dist/codeplumb-${version}.tgz`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
