import { describe, expect, it } from "vitest";
import { expectProportional } from "../testing/ratio.js";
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

  it("takes linear time on a long run that does not end the text", { timeout: 120_000, retry: 2 }, () => {
    const run = (n: number) => `${"/".repeat(n)}a`;
    expect(trimEndChars(run(200_000), "/")).toBe(run(200_000));
    expectProportional(
      () => trimEndChars(run(25_000), "/"),
      () => trimEndChars(run(200_000), "/"),
      8,
    );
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

  it("takes linear time on a long run of #", { timeout: 120_000, retry: 2 }, () => {
    const run = (n: number) => `${"#".repeat(n)}\n`;
    expect(dropQueryAndHash(run(200_000))).toBe("");
    expectProportional(
      () => dropQueryAndHash(run(25_000)),
      () => dropQueryAndHash(run(200_000)),
      8,
    );
  });
});
