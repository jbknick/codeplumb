// MCP Registry entry (issue DIST-1). The registry lists `dev.codeplumb/codeplumb`; each release publishes it with
// `mcp-publisher` (.github/workflows/mcp-registry.yml). This file builds the server.json the publisher reads and compares
// the registry's version with npm's, so a stale entry fails loudly.
//   node scripts/registry.ts server-json <version> [out]   write server.json for a release (default ./server.json)
//   node scripts/registry.ts check [version]               fail when the registry's latest version is not npm's
// Node built-ins only and no sibling imports, so the workflow runs it with plain node (no install step).
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const SERVER_NAME = "dev.codeplumb/codeplumb";
export const NPM_PACKAGE = "codeplumb";
// The single-entry endpoint, so the answer never depends on paging through a list.
export const REGISTRY_URL = `https://registry.modelcontextprotocol.io/v0.1/servers/${encodeURIComponent(SERVER_NAME)}/versions/latest`;
export const NPM_URL = "https://registry.npmjs.org/codeplumb/latest";
const SCHEMA = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";
const VERSION = /^\d+\.\d+\.\d+$/;

/** The server.json for one release: the entry the registry holds today, with the version set in both places. */
export function serverJson(version: string): Record<string, unknown> {
  if (!VERSION.test(version)) throw new Error(`not a release version: ${version}`);
  return {
    $schema: SCHEMA,
    name: SERVER_NAME,
    description:
      "Local-first MCP server & hooks that catch architecture drift, duplicates, and agent collisions.",
    repository: { url: "https://github.com/jbknick/codeplumb", source: "github" },
    version,
    websiteUrl: "https://codeplumb.dev",
    packages: [
      {
        registryType: "npm",
        identifier: NPM_PACKAGE,
        version,
        runtimeHint: "npx",
        transport: { type: "stdio" },
        packageArguments: [{ type: "positional", value: "mcp" }],
      },
    ],
  };
}

type Entry = { server?: { name?: unknown; version?: unknown }; _meta?: unknown };

/** True unless the entry's registry metadata says it is not the latest version. */
function isLatest(entry: Entry): boolean {
  const meta = (entry._meta as Record<string, { isLatest?: boolean }> | undefined)?.[
    "io.modelcontextprotocol.registry/official"
  ];
  return meta?.isLatest !== false;
}

/**
 * The version of the latest entry named SERVER_NAME, or null when there is none. `body` is the answer of the
 * `versions/latest` endpoint (one entry) or of a list (`{ servers: [...] }`, in any order, the latest anywhere in it).
 */
export function registryVersion(body: unknown): string | null {
  const list = (body as { servers?: unknown } | null)?.servers;
  const entries = (Array.isArray(list) ? list : [body]) as Entry[];
  for (const entry of entries) {
    if (entry?.server?.name !== SERVER_NAME || typeof entry.server.version !== "string") continue;
    if (isLatest(entry)) return entry.server.version;
  }
  return null;
}

/** Empty when the registry carries the npm version (and `expected`, when given); otherwise one message saying why not. */
export function compareVersions(registry: string | null, npm: string, expected?: string): string[] {
  if (registry === null) return [`the registry has no entry named ${SERVER_NAME}`];
  const problems: string[] = [];
  if (registry !== npm) problems.push(`the registry has ${registry} but npm has ${npm}`);
  if (expected !== undefined && npm !== expected)
    problems.push(`npm has ${npm}, not the expected ${expected}`);
  return problems;
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return res.json();
}

/** Fetch both and compare. Read-only. */
export async function check(expected?: string): Promise<string[]> {
  const [reg, npm] = await Promise.all([getJson(REGISTRY_URL), getJson(NPM_URL)]);
  const npmVersion = (npm as { version?: unknown }).version;
  if (typeof npmVersion !== "string") return [`npm answered without a version`];
  return compareVersions(registryVersion(reg), npmVersion, expected);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, arg, out] = argv;
  if (cmd === "server-json" && arg) {
    writeFileSync(out ?? "server.json", `${JSON.stringify(serverJson(arg), null, 2)}\n`);
    return 0;
  }
  if (cmd === "check") {
    const problems = await check(arg);
    for (const p of problems) console.error(`MCP Registry check failed: ${p}`);
    if (problems.length === 0) console.log("MCP Registry check passed: the registry version equals npm's.");
    return problems.length === 0 ? 0 : 1;
  }
  console.error("Usage: node scripts/registry.ts server-json <version> [out] | check [version]");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error((e as Error).message);
      process.exit(1);
    },
  );
}
