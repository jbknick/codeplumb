/**
 * The three choices that fix what `codeplumb health` counts. Each value was picked from a measurement on real
 * repositories; `compute.ts` implements only the branch each one selects.
 */

/** Which edge ends count: both ends must be function-like symbols. */
export const EDGE_ENDS = "functions";

/** How the repo scope counts coupling: edges whose two ends sit in different workspaces of the repo. */
export const REPO_COUPLING = "between_workspaces";

/** A function is a hub when its fan-in is above this. */
export const HUB_FAN_IN = 100;

/** The duplicate tiers a health snapshot counts. */
export const DUP_TIERS: readonly string[] = ["exact", "near"];
