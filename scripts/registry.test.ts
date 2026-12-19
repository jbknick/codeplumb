import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { compareVersions, REGISTRY_URL, registryVersion, SERVER_NAME, serverJson } from "./registry.js";

const root = resolve(import.meta.dirname, "..");
const read = (f: string) => readFileSync(join(root, f), "utf8");

// The live `/v0.1/servers/dev.codeplumb%2Fcodeplumb/versions/latest` answer, recorded 2026-12-19 (no live call here).
const recorded = JSON.parse(read("scripts/registry.fixture.json")) as {
  server: Record<string, unknown>;
  _meta: Record<string, { isLatest: boolean }>;
};
const entry = (version: string, isLatest: boolean) => ({
  server: { name: SERVER_NAME, version },
  _meta: { "io.modelcontextprotocol.registry/official": { isLatest } },
});

describe("serverJson", () => {
  it("keeps the registry name and sets the version on the server and the npm package", () => {
    const s = serverJson("1.2.3") as {
      name: string;
      version: string;
      packages: Array<Record<string, unknown>>;
    };
    expect(s.name).toBe("dev.codeplumb/codeplumb");
    expect(s.version).toBe("1.2.3");
    expect(s.packages).toEqual([
      expect.objectContaining({
        registryType: "npm",
        identifier: "codeplumb",
        version: "1.2.3",
        runtimeHint: "npx",
        packageArguments: [{ type: "positional", value: "mcp" }],
      }),
    ]);
  });
  it("deep-equals the entry the registry holds today, for that entry's version", () => {
    expect(serverJson("0.15.3")).toEqual(recorded.server);
  });
  it("matches the mcpName of the published npm package, which the registry checks", () => {
    expect(JSON.parse(read("scripts/npm/package.json")).mcpName).toBe(SERVER_NAME);
  });
  it("refuses a version that is not x.y.z", () => {
    expect(() => serverJson("v1.2.3")).toThrow();
    expect(() => serverJson("1.2")).toThrow();
  });
  it("is written by the CLI as JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "codeplumb-registry-"));
    try {
      execFileSync("node", [
        join(root, "scripts/registry.ts"),
        "server-json",
        "0.15.4",
        join(dir, "server.json"),
      ]);
      expect(JSON.parse(readFileSync(join(dir, "server.json"), "utf8")).version).toBe("0.15.4");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("registryVersion", () => {
  it("reads the version of the latest-version answer", () =>
    expect(registryVersion(recorded)).toBe("0.15.3"));
  it("asks the single-entry endpoint, not page 1 of a list", () => {
    expect(REGISTRY_URL).toBe(
      "https://registry.modelcontextprotocol.io/v0.1/servers/dev.codeplumb%2Fcodeplumb/versions/latest",
    );
  });
  it("finds the latest in a list however it is ordered, even last", () => {
    const list = {
      servers: [
        entry("0.15.1", false),
        entry("0.15.2", false),
        entry("0.15.3", false),
        entry("0.15.4", true),
      ],
    };
    expect(registryVersion(list)).toBe("0.15.4");
    expect(registryVersion({ servers: [...list.servers].reverse() })).toBe("0.15.4");
  });
  it("skips other names, entries that are not latest, and bad bodies", () => {
    expect(registryVersion({ servers: [{ server: { name: "other/x", version: "9.9.9" } }] })).toBeNull();
    expect(registryVersion(entry("0.15.3", false))).toBeNull();
    expect(registryVersion(null)).toBeNull();
    expect(registryVersion({})).toBeNull();
  });
});

describe("compareVersions", () => {
  it("passes when the registry equals npm", () => expect(compareVersions("0.15.4", "0.15.4")).toEqual([]));
  it("fails when the registry is behind npm, saying both versions", () => {
    expect(compareVersions("0.15.3", "0.15.4")).toEqual(["the registry has 0.15.3 but npm has 0.15.4"]);
  });
  it("fails when there is no entry", () => expect(compareVersions(null, "0.15.4")).toHaveLength(1));
  it("fails when npm is not the release just made", () => {
    expect(compareVersions("0.15.4", "0.15.4", "0.15.5")).toHaveLength(1);
    expect(compareVersions("0.15.5", "0.15.5", "0.15.5")).toEqual([]);
  });
});

describe("the release workflow", () => {
  const wf = read(".github/workflows/mcp-registry.yml");
  it("passes the private key by environment only, never on a command line", () => {
    expect(wf).toContain("MCP_PRIVATE_KEY: ${{ secrets.MCP_REGISTRY_PRIVATE_KEY }}");
    expect(wf).not.toMatch(/--private-key/);
    expect(wf).not.toMatch(/(run|echo)[^\n]*secrets\./);
  });
  it("never prints the key (echo, printf, cat, set -x, or the value in a run line)", () => {
    expect(wf).not.toMatch(/\b(echo|printf|cat|tee)\b[^\n]*MCP_PRIVATE_KEY/);
    expect(wf).not.toMatch(/\bprintenv\b/);
    expect(wf).not.toMatch(/^\s*(env|export -p|set)\s*(\||>|$)/m);
    expect(wf).not.toMatch(/set -[a-z]*x/);
  });
  it("logs in by DNS for codeplumb.dev and publishes with --skip-existing", () => {
    expect(wf).toContain('mcp-publisher" login dns --domain codeplumb.dev');
    expect(wf).toContain("mcp-publisher publish --skip-existing");
  });
  it("waits for npm with mcp-publisher, before login", () => {
    expect(wf).toContain("mcp-publisher wait-for-npm");
    expect(wf.indexOf("wait-for-npm")).toBeLessThan(wf.indexOf("login dns"));
  });
  it("runs its steps in order, in the publish directory, from the release tag or the input", () => {
    const order = [
      "Install mcp-publisher",
      "Write server.json",
      "mcp-publisher wait-for-npm",
      "login dns",
      "mcp-publisher publish --skip-existing",
      "scripts/registry.ts check",
    ].map((m) => wf.indexOf(m));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(wf.match(/working-directory: \$\{\{ runner\.temp \}\}\/publish/g)).toHaveLength(2);
    expect(wf).toContain("RELEASE_TAG: ${{ github.event.release.tag_name || inputs.version }}");
  });
  it("pins mcp-publisher and verifies its checksum", () => {
    expect(wf).toMatch(/MCP_PUBLISHER_VERSION: v\d+\.\d+\.\d+/);
    expect(wf).toMatch(/MCP_PUBLISHER_SHA256: [0-9a-f]{64}/);
    expect(wf).toContain("sha256sum --check");
  });
  it("runs in the mcp-registry environment, skips prereleases, keeps minimal permissions", () => {
    expect(wf).toContain("environment: mcp-registry");
    expect(wf).toContain("!github.event.release.prerelease");
    expect(wf).toMatch(/permissions:\n {2}contents: read\n/);
  });
});
