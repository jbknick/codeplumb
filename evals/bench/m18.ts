/**
 * M18 measured report (issue #20): the shipped deeper blast radius in precise mode, on public repos only.
 *
 * Usage (repo root, after `pnpm build && pnpm eval:clone`; put a SCIP TypeScript indexer on PATH or set CODEPLUMB_SCIP_TS):
 *   pnpm exec tsx evals/bench/m18.ts radii                 rows 3 and 4: radius of every PR of the spike's prs.json (slow; cached)
 *   pnpm exec tsx evals/bench/m18.ts walk-time             row 1: shipped walk on n8n, 10 seeds, 3 runs each
 *   pnpm exec tsx evals/bench/m18.ts cli-time              row 2: `codeplumb review --json` on the 10 largest-radius PRs, 3 runs each
 *   pnpm exec tsx evals/bench/m18.ts stable                row 5: sha256 of `review --json` over two fresh data dirs, one range per repo
 *   pnpm exec tsx evals/bench/m18.ts report                rows 3 and 4 from the cached radii
 *
 * Inputs: docs/spikes/blast-depth/prs.json and followups.json (the spike's corpus). The work dir (M18_WORK, default
 * <tmpdir>/codeplumb-m18) holds its own copies of the pinned clones (the shared clones in CODEPLUMB_OSS_DIR are never
 * touched), worktrees, fresh data dirs and caches. The code under test is the shipped `reviewImpact` / `computeImpact`
 * of packages/core (what `codeplumb review` runs); the CLI rows run the built `plugin/dist/cli.js`.
 * Every timing line carries the machine and the load average at the moment of the run.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, cpus, loadavg, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  CONSUMER_KINDS,
  type Consumer,
  compareConsumers,
  compareReachable,
  computeImpact,
  HUB_THRESHOLD,
  type Impact,
  isSymId,
  modifiedChanges,
  openStore,
  resolvePaths,
  reviewDiff,
  reviewImpact,
  type Store,
} from "../../packages/core/src/index.js";
import { ConsumerGraph } from "../../packages/core/src/review/consumers.js";
import { type Repo, readRepos, targetDir } from "../../scripts/eval-lib.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const CLI = join(repoRoot, "plugin/dist/cli.js");
const SPIKE = join(repoRoot, "docs/spikes/blast-depth");
const WORK = process.env.M18_WORK || join(tmpdir(), "codeplumb-m18");
const POOL = Number(process.env.M18_POOL ?? 3);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  if (s.length === 0) return Number.NaN;
  const m = s.length >> 1;
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 29,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const machine = (): string =>
  `${cpus()[0]?.model ?? arch()}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB`;
const load = (): string =>
  loadavg()
    .map((x) => x.toFixed(1))
    .join(" / ");

interface PrEntry {
  repo: string;
  number: number;
  base: string;
  merge: string;
  files: string[];
}
interface Followup {
  repo: string;
  pr: number;
  fix: number;
  editedConsumers: string[];
}

const repoByName = (name: string): Repo => {
  const r = readRepos().find((x) => x.name === name);
  if (!r) throw new Error(`${name} is not in evals/oss/repos.json`);
  return r;
};

// ---- the work dir's own copies, worktrees and fresh data dirs ----

function ensureCopy(r: Repo): string {
  const dir = join(WORK, "repos", r.name);
  if (!existsSync(dir)) {
    mkdirSync(join(WORK, "repos"), { recursive: true });
    const src = targetDir(r);
    if (!existsSync(src)) throw new Error(`${src} is missing; run pnpm eval:clone first`);
    execFileSync("git", ["clone", "-q", "--no-checkout", src, dir], { stdio: "ignore" });
  }
  // The repo part of every id comes from origin, so it must be the pinned URL (not the shared clone's path).
  git(dir, "remote", "set-url", "origin", r.url);
  if (git(dir, "rev-parse", "--is-shallow-repository") === "true")
    git(dir, "fetch", "-q", "--unshallow", "origin");
  return dir;
}

function worktree(r: Repo, name: string, rev: string): string {
  const copy = ensureCopy(r);
  const wt = join(WORK, "wt", name);
  rmSync(wt, { recursive: true, force: true });
  mkdirSync(join(WORK, "wt"), { recursive: true });
  git(copy, "worktree", "prune");
  git(copy, "worktree", "add", "-q", "--detach", wt, rev);
  return wt;
}
function dropWorktree(r: Repo, wt: string): void {
  try {
    git(ensureCopy(r), "worktree", "remove", "--force", wt);
  } catch {
    rmSync(wt, { recursive: true, force: true });
  }
}

const childEnv = (data: string): NodeJS.ProcessEnv => ({ ...process.env, CLAUDE_PLUGIN_DATA: data });

interface InitResult {
  ms: number;
  indexed: number;
  /** The `precise:` line of `codeplumb init`, verbatim ("ts ok (24060 ms)", or the failure reason). */
  precise: string;
}

/** `codeplumb init` in `cwd` with a fresh data dir; precise mode is the default. */
function runInit(cwd: string, data: string): Promise<InitResult> {
  rmSync(data, { recursive: true, force: true });
  const t0 = performance.now();
  return new Promise((res, rej) => {
    const child = spawn("node", [CLI, "init"], {
      cwd,
      env: childEnv(data),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += String(d);
    });
    child.stderr.on("data", (d) => {
      err += String(d);
    });
    child.on("close", (code) => {
      if (code !== 0) return rej(new Error(`init exited ${code}: ${err.slice(-300)}`));
      res({
        ms: Math.round(performance.now() - t0),
        indexed: Number(/Indexed (\d+) files/.exec(out)?.[1] ?? 0),
        precise:
          [...out.matchAll(/precise:\s+(.*)/g)].map((m) => m[1]).join("; ") ||
          "no precise line (inferred edges only)",
      });
    });
  });
}

function openAt(cwd: string, data: string): { store: Store; paths: ReturnType<typeof resolvePaths> } {
  const paths = resolvePaths(cwd, childEnv(data));
  return { store: openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo }), paths };
}

// ---- rows 3 and 4: radii of the spike's PRs ----

interface RadiusRecord {
  repo: string;
  number: number;
  failed?: string;
  precise?: string;
  indexed?: number;
  seeds: number;
  /** Distinct nodes at hops 1 to 3 (`callersByHop`) plus the reachable tier's total: the radius size. */
  size: number;
  reachableTotal: number;
  capHit: boolean;
  hubs: { id: string; consumersTotal: number; fanIn: number }[];
  /** Fan-in of every listed consumer and hub of the radius, as a histogram [fanIn, count]. */
  fanIn: [number, number][];
  /** Listed consumers across tiers in listing order, then the ids hidden inside hubs. */
  listed: { id: string; path: string; tier: "direct" | "potential" | "reachable" }[];
  hubMembers: { id: string; path: string }[];
}

const radiusPath = (p: { repo: string; number: number }): string =>
  join(WORK, "radius", `${p.repo}-${p.number}.json`);

/** The listing the way a reader sees it: direct, then potential, then reachable (each merged over changes, deduplicated). */
function mergedListing(impact: Impact): RadiusRecord["listed"] {
  const seen = new Set<string>();
  const out: RadiusRecord["listed"] = [];
  const tiers: ["direct" | "potential" | "reachable", Consumer[]][] = [
    ["direct", impact.consumers.flatMap((c) => c.direct).sort(compareConsumers)],
    ["potential", impact.consumers.flatMap((c) => c.potential).sort(compareConsumers)],
    ["reachable", impact.consumers.flatMap((c) => c.reachable).sort(compareReachable)],
  ];
  for (const [tier, list] of tiers)
    for (const c of list) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      out.push({ id: c.id, path: c.path, tier });
    }
  return out;
}

async function radiusOf(pr: PrEntry): Promise<RadiusRecord> {
  const r = repoByName(pr.repo);
  const name = `${pr.repo}-${pr.number}`;
  const data = join(WORK, "data", name);
  const base: RadiusRecord = {
    repo: pr.repo,
    number: pr.number,
    seeds: 0,
    size: 0,
    reachableTotal: 0,
    capHit: false,
    hubs: [],
    fanIn: [],
    listed: [],
    hubMembers: [],
  };
  let wt = "";
  try {
    wt = worktree(r, name, pr.base);
    const init = await runInit(wt, data);
    const { store, paths } = openAt(wt, data);
    try {
      const diff = await reviewDiff(paths, pr.base, pr.merge);
      const impact = await reviewImpact(paths, store, diff);
      const g = new ConsumerGraph(store);
      g.preload();
      const listed = mergedListing(impact);
      const hubIds = impact.hubs.map((h) => h.hub);
      const fan = new Map<number, number>();
      for (const id of new Set([...listed.map((l) => l.id), ...hubIds])) {
        const f = g.fanIn(id);
        fan.set(f, (fan.get(f) ?? 0) + 1);
      }
      const members = new Map<string, string>();
      for (const c of impact.consumers)
        for (const h of c.hubs) for (const m of h.members) members.set(m.id, m.path);
      for (const l of listed) members.delete(l.id);
      return {
        ...base,
        precise: init.precise,
        indexed: init.indexed,
        seeds: diff.changes.filter((c) => c.kind !== "added").length,
        size: impact.callersByHop.reduce((n, h) => n + h.ids.length, 0) + impact.reachable.total,
        reachableTotal: impact.reachable.total,
        capHit: impact.notes.some((n) => n.startsWith("The reachable walk stopped")),
        hubs: impact.hubs.map((h) => ({
          id: h.hub,
          consumersTotal: h.consumersTotal,
          fanIn: g.fanIn(h.hub),
        })),
        fanIn: [...fan].sort((a, b) => a[0] - b[0]),
        listed,
        hubMembers: [...members].map(([id, path]) => ({ id, path })).sort((a, b) => cmp(a.id, b.id)),
      };
    } finally {
      store.close();
    }
  } catch (e) {
    return {
      ...base,
      failed:
        String((e as Error).message)
          .split("\n")[0]
          ?.slice(0, 200) ?? "failed",
    };
  } finally {
    if (wt) dropWorktree(r, wt);
    rmSync(data, { recursive: true, force: true });
  }
}

async function radii(): Promise<void> {
  const prs = readJson<PrEntry[]>(join(SPIKE, "prs.json"));
  mkdirSync(join(WORK, "radius"), { recursive: true });
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const pr = prs[next++];
      if (!pr) return;
      if (existsSync(radiusPath(pr))) continue;
      const t0 = performance.now();
      const rec = await radiusOf(pr);
      writeFileSync(radiusPath(pr), JSON.stringify(rec));
      console.log(
        `${pr.repo}#${pr.number}: ${rec.failed ? `FAILED ${rec.failed}` : `${rec.size} nodes, ${rec.precise}`} (${Math.round((performance.now() - t0) / 1000)} s)`,
      );
    }
  };
  await Promise.all(Array.from({ length: POOL }, worker));
}

const loadRadii = (): RadiusRecord[] =>
  readJson<PrEntry[]>(join(SPIKE, "prs.json"))
    .map((p) => (existsSync(radiusPath(p)) ? readJson<RadiusRecord>(radiusPath(p)) : undefined))
    .filter((x): x is RadiusRecord => x !== undefined);

function percentileOf(hist: [number, number][], p: number): number {
  const total = hist.reduce((s, [, c]) => s + c, 0);
  let acc = 0;
  for (const [v, c] of hist) {
    acc += c;
    if (acc >= Math.ceil(p * total)) return v;
  }
  return Number.NaN;
}
function pool(hs: [number, number][][]): [number, number][] {
  const m = new Map<number, number>();
  for (const h of hs) for (const [v, c] of h) m.set(v, (m.get(v) ?? 0) + c);
  return [...m].sort((a, b) => a[0] - b[0]);
}

function report(): void {
  const recs = loadRadii();
  const ok = recs.filter((r) => !r.failed);
  console.log(`## Corpus: ${recs.length} PRs, ${ok.length} indexed, ${recs.length - ok.length} failed`);
  for (const f of recs.filter((r) => r.failed)) console.log(`failed ${f.repo}#${f.number}: ${f.failed}`);
  const precise = new Map<string, number>();
  for (const r of ok) precise.set(`${r.repo}: ${r.precise}`.replace(/\(\d+ ms\)/, ""), 0);
  for (const r of ok) {
    const k = `${r.repo}: ${r.precise}`.replace(/\(\d+ ms\)/, "");
    precise.set(k, (precise.get(k) ?? 0) + 1);
  }
  for (const [k, n] of precise) console.log(`precise status ${k} x${n}`);
  const sizes = ok.map((r) => r.size);
  console.log(
    `radius size: median ${median(sizes)}, max ${Math.max(...sizes)}, non-empty ${sizes.filter((s) => s > 0).length}, cap hits ${ok.filter((r) => r.capHit).length}`,
  );

  // Row 3: hub threshold.
  const spike = readJson<{ prs: { fanIn: [number, number][] }[] }>(join(SPIKE, "results.json"));
  const spikeH = pool(spike.prs.map((p) => p.fanIn));
  const nowH = pool(ok.map((r) => r.fanIn));
  const share = (h: [number, number][], t: number): number =>
    h.filter(([v]) => v <= t).reduce((s, [, c]) => s + c, 0) / h.reduce((s, [, c]) => s + c, 0);
  const tot = (h: [number, number][]): number => h.reduce((s, [, c]) => s + c, 0);
  console.log(`\n## Row 3: fan-in of radius nodes (listed consumers and hubs), pooled over PRs`);
  console.log(
    `spike: ${tot(spikeH)} nodes, p50 ${percentileOf(spikeH, 0.5)}, p90 ${percentileOf(spikeH, 0.9)}, p99 ${percentileOf(spikeH, 0.99)}, max ${spikeH.at(-1)?.[0]}; ${HUB_THRESHOLD} sits at percentile ${(100 * share(spikeH, HUB_THRESHOLD)).toFixed(2)}`,
  );
  console.log(
    `now:   ${tot(nowH)} nodes, p50 ${percentileOf(nowH, 0.5)}, p90 ${percentileOf(nowH, 0.9)}, p99 ${percentileOf(nowH, 0.99)}, max ${nowH.at(-1)?.[0]}; ${HUB_THRESHOLD} sits at percentile ${(100 * share(nowH, HUB_THRESHOLD)).toFixed(2)}`,
  );
  const sp = share(spikeH, HUB_THRESHOLD);
  console.log(
    `fan-in at the spike's percentile (${(100 * sp).toFixed(2)}): spike ${percentileOf(spikeH, sp)}, now ${percentileOf(nowH, sp)}`,
  );
  console.log(
    `nodes above ${HUB_THRESHOLD}: spike ${tot(spikeH) - Math.round(share(spikeH, HUB_THRESHOLD) * tot(spikeH))}, now ${tot(nowH) - Math.round(share(nowH, HUB_THRESHOLD) * tot(nowH))}; PRs with a collapsed hub ${ok.filter((r) => r.hubs.length > 0).length} of ${ok.length}`,
  );

  // Row 4: ranking.
  const fups = readJson<Followup[]>(join(SPIKE, "followups.json"));
  const byKey = new Map(ok.map((r) => [`${r.repo}#${r.number}`, r]));
  const pathOf = (id: string): string => {
    const m = /^(?:sym|file):[^:]+:([^#]+)/.exec(id);
    return m?.[1] ?? id;
  };
  let pairs = 0;
  let unmeasured = 0;
  const ranks: number[] = [];
  const where = { direct: 0, potential: 0, reachable: 0, hub: 0, unlisted: 0 };
  for (const f of fups) {
    const rec = byKey.get(`${f.repo}#${f.pr}`);
    if (!rec) {
      unmeasured++;
      continue;
    }
    pairs++;
    const edited = new Set(f.editedConsumers.map(pathOf));
    const i = rec.listed.findIndex((l) => edited.has(l.path));
    if (i >= 0) {
      ranks.push(i + 1);
      where[(rec.listed[i] as RadiusRecord["listed"][number]).tier]++;
    } else {
      ranks.push(Number.POSITIVE_INFINITY);
      if (rec.hubMembers.some((m) => edited.has(m.path))) where.hub++;
      else where.unlisted++;
    }
  }
  const at = (k: number): string =>
    `${ranks.filter((r) => r <= k).length}/${ranks.length} (${((100 * ranks.filter((r) => r <= k).length) / (ranks.length || 1)).toFixed(0)}%)`;
  console.log(
    `\n## Row 4: ranking over ${pairs} follow-up pairs (${unmeasured} pairs whose PR did not index)`,
  );
  console.log(`median rank ${median(ranks)}; top 10 ${at(10)}; top 25 ${at(25)}; top 20 ${at(20)}`);
  console.log(`first edited consumer found in: ${JSON.stringify(where)}`);
  console.log(`spike (flat list, fan-in desc): top 10 13%, top 20 19%, median rank 177`);
}

// ---- row 1: walk time on n8n ----

async function walkTime(): Promise<void> {
  const r = repoByName("n8n");
  const data = join(WORK, process.env.M18_N8N_DATA ?? "data-n8n-a");
  let wt = join(WORK, "wt", "n8n-head");
  if (!existsSync(join(data, "repos"))) {
    wt = worktree(r, "n8n-head", r.sha);
    const init = await runInit(wt, data);
    console.log(`n8n init: ${init.indexed} files, ${init.ms} ms, precise: ${init.precise}`);
  } else if (!existsSync(wt)) wt = worktree(r, "n8n-head", r.sha);
  const { store } = openAt(wt, data);
  try {
    const fan = new Map<string, Set<string>>();
    for (const e of store.effectiveEdges({ kind: [...CONSUMER_KINDS] })) {
      if (!isSymId(e.dst) || e.src.startsWith("ext:") || e.src === e.dst) continue;
      const s = fan.get(e.dst) ?? new Set<string>();
      s.add(e.src);
      fan.set(e.dst, s);
    }
    const seeds = [...fan.entries()]
      .map(([id, srcs]) => ({ id, n: srcs.size, sym: store.getSymbol(id) }))
      .filter((x) => x.sym?.exported === true && x.sym.kind === "function")
      .sort((a, b) => b.n - a.n || cmp(a.id, b.id))
      .slice(0, 10);
    const files = store.effectiveFiles().length;
    console.log(`n8n: ${files} files indexed at ${r.sha}; machine ${machine()}; load ${load()}`);
    const wall: number[] = [];
    const cpu: number[] = [];
    let capHits = 0;
    for (const s of seeds) {
      const w: number[] = [];
      const c: number[] = [];
      let size = 0;
      let capped = false;
      let loadAt = load();
      for (let i = 0; i < 3; i++) {
        const changes = modifiedChanges(store, [s.id]);
        const c0 = process.cpuUsage();
        const t0 = performance.now();
        const impact = computeImpact(store, changes);
        w.push(performance.now() - t0);
        const u = process.cpuUsage(c0);
        c.push((u.user + u.system) / 1000);
        size = impact.callersByHop.reduce((n, h) => n + h.ids.length, 0) + impact.reachable.total;
        capped = impact.notes.some((n) => n.startsWith("The reachable walk stopped"));
        loadAt = load();
      }
      wall.push(median(w));
      cpu.push(median(c));
      if (capped) capHits++;
      console.log(
        `  seed ${s.id}: hop-1 ${s.n}, radius ${size}, cap ${capped ? "hit" : "not hit"}; wall ${Math.round(median(w))} ms (runs ${w.map((x) => Math.round(x)).join(", ")}), cpu ${Math.round(median(c))} ms; load ${loadAt}`,
      );
    }
    console.log(
      `| n8n shipped walk, wall | ${files} | ${seeds.length} | ${Math.round(median(wall))} | ${Math.round(Math.max(...wall))} | cap hit on ${capHits} of ${seeds.length} seeds | load ${load()} |`,
    );
    console.log(
      `| n8n shipped walk, CPU | ${files} | ${seeds.length} | ${Math.round(median(cpu))} | ${Math.round(Math.max(...cpu))} | | load ${load()} |`,
    );
  } finally {
    store.close();
  }
}

// ---- row 2: review --json end to end on the 10 largest radii ----

async function cliTime(): Promise<void> {
  const prs = readJson<PrEntry[]>(join(SPIKE, "prs.json"));
  const top = loadRadii()
    .filter((r) => !r.failed)
    .sort((a, b) => Number(b.capHit) - Number(a.capHit) || b.size - a.size || a.number - b.number)
    .slice(0, 10);
  console.log(`machine ${machine()}`);
  console.log("| PR | radius | reachable | review --json wall (ms, 3 runs) | median | load |");
  const meds: number[] = [];
  for (const rec of top) {
    const pr = prs.find((p) => p.repo === rec.repo && p.number === rec.number) as PrEntry;
    const r = repoByName(pr.repo);
    const name = `time-${pr.repo}-${pr.number}`;
    const data = join(WORK, "data", name);
    const wt = worktree(r, name, pr.base);
    try {
      await runInit(wt, data);
      const runs: number[] = [];
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        const o = spawnSync("node", [CLI, "review", `${pr.base}...${pr.merge}`, "--json"], {
          cwd: wt,
          env: childEnv(data),
          encoding: "utf8",
          maxBuffer: 1 << 29,
        });
        runs.push(Math.round(performance.now() - t0));
        if (o.status !== 0) throw new Error(`review failed: ${o.stderr.slice(0, 200)}`);
      }
      meds.push(median(runs));
      console.log(
        `| ${pr.repo}#${pr.number} | ${rec.size} | ${rec.reachableTotal} | ${runs.join(", ")} | ${median(runs)} | ${load()} |`,
      );
    } finally {
      dropWorktree(r, wt);
      rmSync(data, { recursive: true, force: true });
    }
  }
  console.log(`slowest median ${Math.max(...meds)} ms; median of medians ${median(meds)} ms`);
}

// ---- row 5: byte-stable output over two fresh data dirs ----

async function stable(): Promise<void> {
  const prs = readJson<PrEntry[]>(join(SPIKE, "prs.json"));
  const recs = loadRadii().filter((r) => !r.failed && r.size > 0);
  const pick = (repo: string): PrEntry => {
    const mine = recs.filter((r) => r.repo === repo).sort((a, b) => a.size - b.size || a.number - b.number);
    const mid = mine[mine.length >> 1] as RadiusRecord;
    return prs.find((p) => p.repo === repo && p.number === mid.number) as PrEntry;
  };
  const n8n = repoByName("n8n");
  const cases: { repo: string; label: string; rev: string; range: (wt: string) => string }[] = [
    ...["cal.com", "formbricks"].map((repo) => {
      const pr = pick(repo);
      return {
        repo,
        label: `${repo}#${pr.number}`,
        rev: pr.base,
        range: () => `${pr.base}...${pr.merge}`,
      };
    }),
    {
      repo: "n8n",
      label: "n8n pinned HEAD~5...HEAD (n8n has no PR in the spike corpus)",
      rev: n8n.sha,
      range: () => `${n8n.sha}~5...${n8n.sha}`,
    },
  ];
  for (const c of cases) {
    const r = repoByName(c.repo);
    const hashes: string[] = [];
    const sizes: number[] = [];
    for (const k of ["a", "b"]) {
      const name = `stable-${c.repo}-${k}`;
      const data = join(WORK, "data", name);
      const wt = worktree(r, name, c.rev);
      try {
        const init = await runInit(wt, data);
        const o = spawnSync("node", [CLI, "review", c.range(wt), "--json"], {
          cwd: wt,
          env: childEnv(data),
          encoding: "utf8",
          maxBuffer: 1 << 29,
        });
        if (o.status !== 0) throw new Error(`review failed: ${o.stderr.slice(0, 200)}`);
        hashes.push(sha256(o.stdout));
        sizes.push(o.stdout.length);
        console.log(`  ${c.label} data dir ${k}: precise ${init.precise}; ${o.stdout.length} bytes`);
      } finally {
        dropWorktree(r, wt);
        rmSync(data, { recursive: true, force: true });
      }
    }
    console.log(
      `| ${c.label} | ${(hashes[0] as string).slice(0, 16)} | ${(hashes[1] as string).slice(0, 16)} | ${hashes[0] === hashes[1] ? "identical" : "DIFFERENT"} | ${sizes[0]} bytes |`,
    );
  }
}

const step = process.argv[2];
if (step === "radii") await radii();
else if (step === "walk-time") await walkTime();
else if (step === "cli-time") await cliTime();
else if (step === "stable") await stable();
else if (step === "report") report();
else {
  console.error("usage: m18.ts radii | walk-time | cli-time | stable | report");
  process.exitCode = 2;
}
