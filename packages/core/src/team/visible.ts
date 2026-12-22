import type { Collision } from "@codeplumb/protocol";

/** Whether the collisions beyond `direct` are on: yes when the server named no features (`undefined`). */
export function deepCollisionsOn(features: ReadonlySet<string> | undefined): boolean {
  return features === undefined || features.has("deep_collisions");
}

/**
 * The collisions to show, by the team server's feature list (`readTeamFeatures`). With deep collisions on, the input
 * itself; off, only the `direct` ones, without their landing advice (`land_first`, `land_first_reason`).
 */
export function visibleCollisions(
  collisions: Collision[],
  features: ReadonlySet<string> | undefined,
): Collision[] {
  if (deepCollisionsOn(features)) return collisions;
  return collisions
    .filter((c) => c.tier === "direct")
    .map(({ land_first: _first, land_first_reason: _reason, ...c }) => c);
}
