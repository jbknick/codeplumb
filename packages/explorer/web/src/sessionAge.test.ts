import { describe, expect, it } from "vitest";
import { sessionAge, sessionAgeText } from "./sessionAge.ts";

const PULLED = "2026-11-25T14:00:00Z";
/** The age of a change set updated `seconds` before the pull. */
const age = (seconds: number) =>
  sessionAge(new Date(Date.parse(PULLED) - seconds * 1000).toISOString(), PULLED);

describe("sessionAge", () => {
  it("reads 0 s as just now", () => {
    expect(age(0)).toEqual({ label: "just now", idle: false });
  });

  it("reads 119 s as just now", () => {
    expect(age(119)).toEqual({ label: "just now", idle: false });
  });

  it("reads 2 min as 2 min ago", () => {
    expect(age(120)).toEqual({ label: "2 min ago", idle: false });
  });

  it("reads 59 min as 59 min ago", () => {
    expect(age(59 * 60)).toEqual({ label: "59 min ago", idle: true });
  });

  it("reads 60 min as 1 h ago", () => {
    expect(age(60 * 60).label).toBe("1 h ago");
  });

  it("marks 31 min idle and 30 min not", () => {
    expect(age(31 * 60)).toEqual({ label: "31 min ago", idle: true });
    expect(age(30 * 60).idle).toBe(false);
  });

  it("reads 5 h as 5 h ago", () => {
    expect(age(5 * 3600)).toEqual({ label: "5 h ago", idle: true });
  });

  it("rounds down, and counts a time after the pull as 0", () => {
    expect(age(179).label).toBe("2 min ago");
    expect(age(-90)).toEqual({ label: "just now", idle: false });
  });

  it("says the age is unknown when a time does not parse", () => {
    expect(sessionAge("not a time", PULLED)).toEqual({ label: "age unknown", idle: false });
    expect(sessionAge(PULLED, "")).toEqual({ label: "age unknown", idle: false });
  });

  it("gives the same words every time for the same two times", () => {
    expect(age(5 * 60)).toEqual(age(5 * 60));
  });

  it("words the idle suffix in the row", () => {
    expect(sessionAgeText(age(5 * 60))).toBe("5 min ago");
    expect(sessionAgeText(age(45 * 60))).toBe("45 min ago · idle");
  });
});
