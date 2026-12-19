import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { compareVersions, registryVersion, SERVER_NAME, serverJson } from "./registry.js";

const root = resolve(import.meta.dirname, "..");
const read = (f: string) => readFileSync(join(root, f), "utf8");

// The shape of the live `/v0.1/servers?search=codeplumb` answer (recorded 2026-12-19; no live call here).
const live = {
  servers: [
    {
      server: {
        name: SERVER_NAME,
        version: "0.15.3",
        packages: [{ registryType: "npm", version: "0.15.3" }],
      },
      _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true } },
    },
  ],
  metadata: { count: 1 },
};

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
  it("reads the version of the latest entry", () => expect(registryVersion(live)).toBe("0.15.3"));
  it("skips other names, entries that are not latest, and bad bodies", () => {
    expect(registryVersion({ servers: [{ server: { name: "other/x", version: "9.9.9" } }] })).toBeNull();
    const old = structuredClone(live);
    (old.servers[0] as { _meta: Record<string, { isLatest: boolean }> })._meta[
      "io.modelcontextprotocol.registry/official"
    ].isLatest = false;
    expect(registryVersion(old)).toBeNull();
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
  it("pins mcp-publisher and verifies its checksum", () => {
    expect(wf).toMatch(/MCP_PUBLISHER_VERSION: v\d+\.\d+\.\d+/);
    expect(wf).toMatch(/MCP_PUBLISHER_SHA256: [0-9a-f]{64}/);
    expect(wf).toContain("sha256sum --check");
  });
  it("keeps minimal permissions", () => expect(wf).toMatch(/permissions:\n {2}contents: read\n/));
});
