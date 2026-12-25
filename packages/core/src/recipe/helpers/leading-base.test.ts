import { describe, expect, it } from "vitest";
import { pathAfterBase } from "./leading-base.js";

describe("leading-base", () => {
  it("drops an environment base and keeps the path after it", () => {
    expect(pathAfterBase([{ name: "process.env.API" }, "/users"])).toEqual(["/users"]);
  });

  it("drops a constant base the index could not read", () => {
    expect(pathAfterBase([{ name: "BASE", sym: "a.ts#BASE" }, "/users/", { name: "id" }])).toEqual([
      "/users/",
      { name: "id" },
    ]);
  });

  it("drops a call base", () => {
    expect(pathAfterBase([{ name: "getBase" }, "/users"])).toEqual(["/users"]);
  });

  it("returns a path that starts with text as it is", () => {
    const expr = ["/users/", { name: "id" }];
    expect(pathAfterBase(expr)).toBe(expr);
  });

  it("gives null when the text after the base is not a path (an absolute URL)", () => {
    expect(pathAfterBase([{ name: "BASE" }, "https://other.test/x"])).toBeNull();
  });

  it("gives null when no part is readable", () => {
    expect(pathAfterBase([{ name: "url" }])).toBeNull();
    expect(pathAfterBase([{ name: "a" }, { name: "b" }, "/x"])).toBeNull();
    expect(pathAfterBase([])).toBeNull();
  });
});
