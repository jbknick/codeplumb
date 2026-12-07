#!/usr/bin/env node
// The `codeplumb` bin of the npm package (spec section 1, "Releases"; written as bin/codeplumb.js by packNpm). Node
// built-ins only. The package has no dependencies: it runs like an installed plugin, which installs the native sets
// into the data dir and links them as <root>/node_modules (spec section 4, "deps/"). npm owns the directory it unpacked
// the package into and prunes a node_modules it finds there, through the link, so the bin first copies the package
// once per build to <data dir>/npm/<version>-<hash>/ and runs from that copy. `codeplumb mcp` starts the MCP server
// (dist/mcp.js); anything else runs the CLI through dist/bootstrap.js, as plugin/bin/codeplumb does.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKIPPED = new Set(["node_modules", ".complete"]);

/** Every file under `dir`, relative, sorted, skipping node_modules. */
function files(dir, rel = "") {
  const out = [];
  for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
    if (SKIPPED.has(name)) continue;
    const file = rel ? `${rel}/${name}` : name;
    const st = fs.lstatSync(path.join(dir, file));
    if (st.isDirectory()) out.push(...files(dir, file));
    else if (st.isFile()) out.push(file);
  }
  return out;
}

/** The data dir, as `depsDataBase` picks it for a root that is not an installed plugin. */
function dataBase(env) {
  return (
    env.CLAUDE_PLUGIN_DATA ||
    env.PLUGIN_DATA ||
    env.CODEPLUMB_DATA_DIR ||
    path.join(env.HOME || os.homedir(), ".codeplumb", "data")
  );
}

/** The copy of `pkg` this build runs from, made on first use (written to a temporary dir, then renamed into place). */
export function runtimeRoot(pkg, env = process.env) {
  const { version } = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8"));
  const list = files(pkg);
  const hash = createHash("sha256");
  for (const file of list) hash.update(`${file}\0${fs.statSync(path.join(pkg, file)).size}\0`);
  const dir = path.join(dataBase(env), "npm", `${version}-${hash.digest("hex").slice(0, 12)}`);
  if (fs.existsSync(path.join(dir, ".complete"))) return dir;
  const tmp = `${dir}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const file of list) {
    fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
    fs.copyFileSync(path.join(pkg, file), path.join(tmp, file));
    fs.chmodSync(path.join(tmp, file), fs.statSync(path.join(pkg, file)).mode & 0o777);
  }
  fs.writeFileSync(path.join(tmp, ".complete"), `${version}\n`);
  try {
    fs.renameSync(tmp, dir);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (!fs.existsSync(path.join(dir, ".complete"))) throw e; // else another process made it first
  }
  return dir;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = runtimeRoot(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
  if (!process.env.CLAUDE_PLUGIN_ROOT) process.env.CLAUDE_PLUGIN_ROOT = root;
  const mcp = process.argv[2] === "mcp";
  if (mcp) process.argv.splice(2, 1);
  await import(pathToFileURL(path.join(root, "dist", mcp ? "mcp.js" : "bootstrap.js")).href);
}
