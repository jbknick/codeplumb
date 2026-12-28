import { createHash } from "node:crypto";
import {
  AreaEntrySchema,
  areaImpact,
  deleteEstimate,
  isAreaNode,
  listEstimates,
  MAX_AREA_NODES,
  nameOfSymId,
  type PlanEstimate,
  pathOfFileId,
  pathOfSymId,
  readEstimate,
  type Store,
  saveEstimate,
} from "@codeplumb/core";
import { z } from "zod";
import { HttpError } from "./errors.js";
import type { ApiContext } from "./types.js";

/** The routes of the plan estimates (spec section 11). The overlay's `estimates` table is all they write. */

export const MAX_ESTIMATE_BODY_BYTES = 64 * 1024;
const ID_ROUTE = /^\/api\/estimates\/([^/]+)$/;
/** More entries than an area holds are accepted by the body schema so that they get `area_too_large`. */
const BodySchema = z
  .object({
    area: z.array(AreaEntrySchema).max(500),
    state: z.enum(["proposed", "confirmed"]),
    version: z.string().max(64),
  })
  .strict();

/** Changes whenever the stored estimate does, also when another process (the MCP tool) saved it. */
const versionOf = (estimate: PlanEstimate): string =>
  createHash("sha256").update(JSON.stringify(estimate)).digest("hex").slice(0, 16);

export interface EstimateSummary {
  plan_id: string;
  state: PlanEstimate["state"];
  base_sha: string;
  area_total: number;
}

/** An area id that is still in the index, with what the panel and the map need to show it. Names are untrusted text. */
export interface EstimateNode {
  id: string;
  name: string;
  /** Repo-relative path of the file, or the folder of a workspace. */
  path: string;
  /** The workspace that holds it, so a map without the file can highlight the workspace. */
  ws: string | null;
}

export function estimateList({ store }: ApiContext): { estimates: EstimateSummary[] } {
  return {
    estimates: listEstimates(store).map((e) => ({
      plan_id: e.plan_id,
      state: e.state,
      base_sha: e.base_sha,
      area_total: e.area.length,
    })),
  };
}

function nodeReader(store: Store): (id: string) => EstimateNode {
  const workspaces = new Map(store.listWorkspaces().map((w) => [w.id, w]));
  return (id) => {
    const ws = workspaces.get(id);
    if (ws) return { id, name: ws.name, path: ws.dir, ws: id };
    const isFile = id.startsWith("file:");
    const symbol = isFile ? undefined : store.getSymbol(id);
    const file = store.effectiveFile(isFile ? id : (symbol?.fileId ?? ""));
    const path = file?.path ?? (isFile ? pathOfFileId(id) : (pathOfSymId(id) ?? id));
    return {
      id,
      name: isFile ? path.slice(path.lastIndexOf("/") + 1) : (symbol?.name ?? nameOfSymId(id) ?? id),
      path,
      ws: file?.workspaceId ?? null,
    };
  };
}

function detail({ store }: ApiContext, estimate: PlanEstimate) {
  const present = estimate.area.filter((a) => isAreaNode(store, a.id));
  const known = new Set(present.map((a) => a.id));
  const read = nodeReader(store);
  return {
    estimate,
    version: versionOf(estimate),
    radius: areaImpact(store, present).radius,
    missing: estimate.area.filter((a) => !known.has(a.id)).map((a) => a.id),
    nodes: present.map((a) => read(a.id)),
  };
}

function find(ctx: ApiContext, planId: string): PlanEstimate {
  const estimate = readEstimate(ctx.store, planId);
  if (!estimate) throw new HttpError(404, "Unknown estimate");
  return estimate;
}

export const estimateDetail = (ctx: ApiContext, planId: string) => detail(ctx, find(ctx, planId));

export function isEstimateWrite(method: string, pathname: string): boolean {
  return (method === "PUT" || method === "DELETE") && ID_ROUTE.test(pathname);
}

/** Runs an estimate write (`isEstimateWrite` was true). Returns undefined for DELETE, which answers 204. */
export function estimateWrite(ctx: ApiContext, method: string, pathname: string, body: unknown): unknown {
  let planId: string;
  try {
    planId = decodeURIComponent(ID_ROUTE.exec(pathname)?.[1] ?? "");
  } catch {
    throw new HttpError(400, "Malformed id");
  }
  if (method === "DELETE") {
    if (!deleteEstimate(ctx.store, planId)) throw new HttpError(404, "Unknown estimate");
    return undefined;
  }
  const parsed = BodySchema.safeParse(body);
  if (!parsed.success) throw new HttpError(400, "Invalid estimate");
  const { area, state, version } = parsed.data;
  if (new Set(area.map((a) => a.id)).size > MAX_AREA_NODES) throw new HttpError(400, "area_too_large");
  // One transaction, so no other process saves between the version check and the write.
  const saved = ctx.store.tx(() => {
    const before = find(ctx, planId);
    if (versionOf(before) !== version) throw new HttpError(409, "estimate_changed");
    // An id that left the index may stay in the area; a new one must name something the index holds.
    const had = new Set(before.area.map((a) => a.id));
    if (area.some((a) => !had.has(a.id) && !isAreaNode(ctx.store, a.id)))
      throw new HttpError(400, "not_in_index");
    return saveEstimate(ctx.store, { ...before, area, state });
  });
  return detail(ctx, saved);
}
