import { describe, expect, it } from "vitest";
import { requestText } from "./review.js";

describe("requestText host model selection", () => {
  it("selects haiku/rule-reviewer for claude, luna for codex, helium for antigravity, and calling model otherwise", () => {
    expect(requestText("claude", "abc123")).toContain("codeplumb:rule-reviewer agent (haiku)");
    expect(requestText(undefined, "abc123")).toContain("codeplumb:rule-reviewer agent (haiku)");
    expect(requestText("codex", "abc123")).toContain("a luna subagent");
    expect(requestText("codex", "abc123")).toContain("codeplumb_review_claim with review_id abc123");
    expect(requestText("antigravity", "abc123")).toContain("a helium subagent");
    expect(requestText("grok", "abc123")).toContain("a subagent using the calling model");
    expect(requestText("opencode", "abc123")).toContain("a subagent using the calling model");
    expect(requestText("copilot", "abc123")).toContain("a subagent using the calling model");
  });
});
