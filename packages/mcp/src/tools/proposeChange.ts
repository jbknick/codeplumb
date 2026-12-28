import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  type AreaEntry,
  areaSymbols,
  computeImpact,
  isSensitive,
  modifiedChanges,
  normalizeArea,
  type Store,
  saveEstimate,
} from "@codeplumb/core";
import { z } from "zod";
import { InvalidInputError, MAX_RESPONSE_CHARS } from "../envelope.js";
import { defineTool } from "../tool.js";
import { workspaceRelative } from "./rulesFor.js";

export const MAX_PLAN_CHARS = 20_000;
const MAX_HUBS = 10;

/** The id of a plan file. Reads it only to check its size; nothing of its text is kept. */
function filePlanId(root: string, input: string): string {
  const rel = workspaceRelative(root, input);
  if (rel === undefined) throw new InvalidInputError("plan_path must be a file inside the repository.");
  // A plan id is one line.
  if (/[\n\r\u2028\u2029]/.test(rel)) throw new InvalidInputError("plan_path may not contain a line break.");
  if (isSensitive(rel)) throw new InvalidInputError("plan_path names a sensitive file.");
  let chars: number;
  try {
    const stat = statSync(join(root, rel));
    if (!stat.isFile()) throw new Error("not a file");
    // A character is at most 4 bytes, so a larger file is over the limit without reading it.
    chars = stat.size > MAX_PLAN_CHARS * 4 ? stat.size : readFileSync(join(root, rel), "utf8").length;
  } catch {
    throw new InvalidInputError("plan_path is not a readable file.");
  }
  if (chars > MAX_PLAN_CHARS) {
    throw new InvalidInputError(
      "Plan file is over 20,000 characters. Shorten it or paste the part that matters.",
    );
  }
  return `plan:file:${rel}`;
}

const textPlanId = (text: string): string =>
  `plan:text:${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;

function headSha(root: string): string {
  try {
    const out = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim();
  } catch {
    throw new InvalidInputError("The repository has no commits. Commit once, then propose the area again.");
  }
}

function isKnown(store: Store, workspaces: ReadonlySet<string>, id: string): boolean {
  if (id.startsWith("file:")) return store.effectiveFile(id)?.deleted === false;
  if (id.startsWith("ws:")) return workspaces.has(id);
  return store.getSymbol(id) !== undefined;
}

export const proposeChangeTool = defineTool({
  name: "codeplumb_propose_change",
  description:
    "Saves the area of the code a plan will probably touch, as a proposal the user confirms or edits, and returns its blast radius. " +
    "Give exactly one of plan_path (a file in the repository, at most 20,000 characters) or plan_text (the pasted plan, at most 20,000 characters), and area: node ids (sym:..., file:..., ws:...) with a confidence from 0 to 1. The plan's text is only used to name the proposal: it is never stored or returned. " +
    "Ids that are not in the index are dropped and only counted; the 40 most confident of the rest are kept. " +
    "Returns {plan_id, state, area: [{id, confidence}], dropped, radius: {direct, potential, reachable}, hubs: [{hub, consumersTotal}]}: radius counts what is affected at hop 1, at hops 2-3, and at hop 4 or later. dropped is how many ids were dropped. Lists are cut to fit; area_total gives the full count. Runs no model; saves to this machine only.",
  inputSchema: {
    plan_path: z.string().min(1).max(500).optional().describe("Repo-relative path of the plan file"),
    plan_text: z.string().min(1).max(MAX_PLAN_CHARS).optional().describe("The pasted plan"),
    area: z
      .array(z.object({ id: z.string().min(1).max(1024), confidence: z.number().min(0).max(1) }))
      .max(200),
  },
  run({ plan_path, plan_text, area }, { paths, store }) {
    if ((plan_path === undefined) === (plan_text === undefined)) {
      throw new InvalidInputError("Give exactly one of plan_path or plan_text.");
    }
    const planId =
      plan_path !== undefined ? filePlanId(paths.root, plan_path) : textPlanId(plan_text as string);
    const workspaces = new Set(store.listWorkspaces().map((w) => w.id));
    const known: AreaEntry[] = [];
    const dropped = new Set<string>();
    for (const a of area) {
      if (isKnown(store, workspaces, a.id)) known.push(a);
      // An unknown id is model text that can repeat the plan's words, so it is counted and never returned.
      else dropped.add(a.id);
    }
    const kept = normalizeArea(known);
    const impact = computeImpact(store, modifiedChanges(store, areaSymbols(store, kept)));
    const atHop = (from: number, to: number): number =>
      impact.callersByHop.filter((h) => h.hop >= from && h.hop <= to).reduce((n, h) => n + h.ids.length, 0);
    const saved = saveEstimate(store, {
      plan_id: planId,
      state: "proposed",
      base_sha: headSha(paths.root),
      area: kept,
    });

    const out = {
      plan_id: saved.plan_id,
      state: saved.state,
      area: [...saved.area],
      dropped: dropped.size,
      radius: { direct: atHop(1, 1), potential: atHop(2, 3), reachable: impact.reachable.total },
      hubs: impact.hubs.slice(0, MAX_HUBS),
    } as Record<string, unknown> & { area: unknown[]; hubs: unknown[] };
    // Cut from the end of whichever list is longest, so the least confident nodes and the smallest hubs go first.
    const size = (v: unknown): number => JSON.stringify(v).length;
    while (size(out) > MAX_RESPONSE_CHARS) {
      const [longest] = [out.area, out.hubs].sort((a, b) => size(b) - size(a));
      if (longest === undefined || longest.length === 0) break;
      longest.pop();
      if (longest === out.area) out.area_total = saved.area.length;
    }
    return out;
  },
});
