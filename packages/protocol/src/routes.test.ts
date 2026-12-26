import { afterEach, describe, expect, it } from "vitest";
import { FIELD_SINCE, HEADER_PROTOCOL, PROTOCOL_VERSION, ROUTES, supports } from "./index.js";

describe("supports", () => {
  const shipped = { ...FIELD_SINCE };
  afterEach(() => {
    for (const key of Object.keys(FIELD_SINCE)) delete FIELD_SINCE[key];
    Object.assign(FIELD_SINCE, shipped);
  });

  it("is at version 10, lists the lookup route as introduced by 2, session change sets by 3, collisions by 4, health by 5, drift counts by 6, endpoints by 7, rule uses by 8, file sizes by 9 and bug origins by 10", () => {
    expect(PROTOCOL_VERSION).toBe(10);
    expect(HEADER_PROTOCOL).toBe("X-CodePlumb-Protocol");
    expect(FIELD_SINCE).toEqual({
      "POST /v1/descriptions/lookup": 2,
      session_change_sets: 3,
      collisions: 4,
      health: 5,
      health_delta: 5,
      drift_counts: 6,
      "POST /v1/repos/:repo/counts": 6,
      endpoints: 7,
      "POST /v1/cross-repo": 7,
      rule_uses: 8,
      file_sizes: 9,
      bug_origins: 10,
    });
    expect(supports(7, "rule_uses")).toBe(false);
    expect(supports(undefined, "rule_uses")).toBe(false);
    expect(supports(8, "rule_uses")).toBe(true);
    expect(supports(8, "file_sizes")).toBe(false);
    expect(supports(undefined, "file_sizes")).toBe(false);
    expect(supports(9, "file_sizes")).toBe(true);
    expect(supports(9, "bug_origins")).toBe(false);
    expect(supports(undefined, "bug_origins")).toBe(false);
    expect(supports(10, "bug_origins")).toBe(true);
    expect(supports(6, "endpoints")).toBe(false);
    expect(supports(undefined, "endpoints")).toBe(false);
    expect(supports(7, "endpoints")).toBe(true);
    expect(supports(6, "POST /v1/cross-repo")).toBe(false);
    expect(supports(7, "POST /v1/cross-repo")).toBe(true);
    expect(FIELD_SINCE.collisions).toBe(4);
    expect(supports(3, "collisions")).toBe(false);
    expect(supports(undefined, "collisions")).toBe(false);
    expect(supports(4, "collisions")).toBe(true);
    expect(FIELD_SINCE.health).toBe(5);
    expect(FIELD_SINCE.health_delta).toBe(5);
    expect(supports(4, "health")).toBe(false);
    expect(supports(undefined, "health")).toBe(false);
    expect(supports(5, "health")).toBe(true);
    expect(supports(4, "health_delta")).toBe(false);
    expect(supports(5, "health_delta")).toBe(true);
    expect(supports(3, "session_change_sets")).toBe(true);
    expect(supports(2, "session_change_sets")).toBe(false);
    expect(supports(undefined, "session_change_sets")).toBe(false);
    expect(supports(3, "session_change_sets")).toBe(true);
    expect(supports(1, "POST /v1/descriptions/lookup")).toBe(false);
    expect(supports(undefined, "POST /v1/descriptions/lookup")).toBe(false);
    expect(supports(2, "POST /v1/descriptions/lookup")).toBe(true);
  });

  it("is true for a key that is not in FIELD_SINCE and for an unknown server maximum", () => {
    expect(supports(1, "anything")).toBe(true);
    expect(supports(undefined, "anything")).toBe(true);
  });

  it("is true only when the server maximum is at least the version of the key", () => {
    FIELD_SINCE["new.field"] = 3;
    expect(supports(undefined, "new.field")).toBe(false);
    expect(supports(1, "new.field")).toBe(false);
    expect(supports(2, "new.field")).toBe(false);
    expect(supports(3, "new.field")).toBe(true);
    expect(supports(4, "new.field")).toBe(true);
    expect(supports(2, "other")).toBe(true);
  });
});

describe("ROUTES", () => {
  it("lists the fifteen routes with their methods and auth", () => {
    const table = Object.values(ROUTES).map((r) => `${r.method} ${r.path} ${r.auth.join("|")}`);
    expect(table).toEqual([
      "GET /v1/whoami ci|user",
      "POST /v1/repos/:repo/uploads ci|user",
      "PUT /v1/uploads/:id/parts/:n ci|user",
      "GET /v1/uploads/:id ci|user",
      "POST /v1/repos/:repo/change-sets/:id/close ci|user",
      "GET /v1/pull ci|user",
      "POST /v1/descriptions user",
      "POST /v1/descriptions/lookup user",
      "POST /v1/cross-repo ci|user",
      "POST /v1/repos/:repo/counts user",
      "POST /v1/repos/:repo/bug-origins ci|user",
      "PUT /v1/repos/:repo/groups/:id user",
      "DELETE /v1/repos/:repo/groups/:id user",
      "PUT /v1/repos/:repo/views/:id user",
      "DELETE /v1/repos/:repo/views/:id user",
    ]);
  });

  it("the part route can answer conflict and budget", () => {
    expect(ROUTES.putPart.errors).toContain("conflict");
    expect(ROUTES.putPart.errors).toContain("budget");
    expect(ROUTES.putPart.errors).toContain("too_large");
  });

  it("the group and view save routes can answer conflict and too_large", () => {
    for (const route of [ROUTES.putGroup, ROUTES.putView]) {
      expect(route.errors).toContain("conflict");
      expect(route.errors).toContain("too_large");
    }
  });
});
