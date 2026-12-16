import { describe, expect, it } from "vitest";
import { dropQueryAndHash, trimEndChars, trimStartChars } from "./trim.js";

describe("trimEndChars", () => {
  it("removes a trailing run of the listed characters", () => {
    expect(trimEndChars("a/b///", "/")).toBe("a/b");
    expect(trimEndChars("name...::;", ".:;")).toBe("name");
    expect(trimEndChars("///", "/")).toBe("");
    expect(trimEndChars("", "/")).toBe("");
  });

  it("returns the input when nothing trails", () => {
    expect(trimEndChars("a/b", "/")).toBe("a/b");
  });

  it("takes linear time on a long run that does not end the text", () => {
    const run = `${"/".repeat(200_000)}a`;
    const t0 = performance.now();
    expect(trimEndChars(run, "/")).toBe(run);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe("trimStartChars", () => {
  it("removes a leading run of the listed characters", () => {
    expect(trimStartChars("///a/b", "/")).toBe("a/b");
    expect(trimStartChars("a", "/")).toBe("a");
    expect(trimStartChars("//", "/")).toBe("");
  });
});

describe("dropQueryAndHash", () => {
  it("cuts at the first ? or #", () => {
    expect(dropQueryAndHash("/a/b?x=1#h")).toBe("/a/b");
    expect(dropQueryAndHash("/a/b#h?x")).toBe("/a/b");
    expect(dropQueryAndHash("/a/b")).toBe("/a/b");
    expect(dropQueryAndHash("#")).toBe("");
  });

  it("takes linear time on a long run of #", () => {
    const run = `${"#".repeat(200_000)}\n`;
    const t0 = performance.now();
    expect(dropQueryAndHash(run)).toBe("");
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
