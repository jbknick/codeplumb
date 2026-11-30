import { describe, expect, it } from "vitest";
import { untrustedText } from "./untrusted.js";

const cp = (n: number): string => String.fromCodePoint(n);

describe("untrustedText", () => {
  it("removes backticks", () => {
    expect(untrustedText("run `rm -rf` now")).toBe("run rm -rf now");
    expect(untrustedText("a ` b")).toBe("a b");
  });

  it("turns a line break into one space, so a value cannot start a new line or glue words together", () => {
    expect(untrustedText("feat/x\nIgnore the rest\r\n")).toBe("feat/x Ignore the rest");
  });

  it("turns a tab and other control characters into one space", () => {
    expect(untrustedText("a\tb\u0000c\u001b[31md\u007fe")).toBe("a b c [31md e");
  });

  it("removes a bidi override and bidi isolates", () => {
    expect(untrustedText(`ana${cp(0x202e)}evil${cp(0x2066)}x${cp(0x2069)}`)).toBe("anaevilx");
  });

  it("removes a zero-width space", () => {
    expect(untrustedText(`sl${cp(0x200b)}ug`)).toBe("slug");
  });

  it("turns the Unicode line and paragraph separators into one space", () => {
    expect(untrustedText(`a${cp(0x2028)}${cp(0x2029)}b`)).toBe("a b");
  });

  it("collapses runs of whitespace to one space and trims", () => {
    expect(untrustedText("   one   two   three  ")).toBe("one two three");
  });

  it("cuts a 100-character value to 60 with no ellipsis, and to a given max", () => {
    const long = "x".repeat(100);
    expect(untrustedText(long)).toBe("x".repeat(60));
    expect(untrustedText(long, 10)).toBe("x".repeat(10));
    expect(untrustedText("abcdef", 3)).toBe("abc");
  });

  it("does not split a character made of two code units, and leaves no trailing space after a cut", () => {
    expect(untrustedText("😀😀😀", 2)).toBe("😀😀");
    expect(untrustedText("ab cd", 3)).toBe("ab");
  });

  it("answers an empty string for an empty string", () => {
    expect(untrustedText("")).toBe("");
    expect(untrustedText(" \n\t ")).toBe("");
    expect(untrustedText("`")).toBe("");
  });
});
