import { describe, expect, it } from "vitest";
import { HARNESS_MODELS, modelForHost, modelRoutingSummary, normalizeModelHost } from "./models.js";

describe("harness model selection", () => {
  it("normalizes known host and MCP client names", () => {
    expect(normalizeModelHost("claude")).toBe("claude");
    expect(normalizeModelHost("Claude Code")).toBe("claude");
    expect(normalizeModelHost("codex")).toBe("codex");
    expect(normalizeModelHost("OpenAI Codex CLI")).toBe("codex");
    expect(normalizeModelHost("gemini")).toBe("gemini");
    expect(normalizeModelHost("gemini-cli")).toBe("gemini");
    expect(normalizeModelHost("antigravity")).toBe("antigravity");
    expect(normalizeModelHost("agy")).toBe("antigravity");
    expect(normalizeModelHost("cursor")).toBeUndefined();
    expect(normalizeModelHost("grok")).toBeUndefined();
    expect(normalizeModelHost("opencode")).toBeUndefined();
    expect(normalizeModelHost("copilot")).toBeUndefined();
    expect(normalizeModelHost(undefined)).toBeUndefined();
  });

  it("maps fast tier to haiku / luna / helium and falls back to null", () => {
    expect(modelForHost("claude", "fast")).toBe("haiku");
    expect(modelForHost("codex", "fast")).toBe("luna");
    expect(modelForHost("gemini", "fast")).toBe("helium");
    expect(modelForHost("antigravity", "fast")).toBe("helium");
    expect(modelForHost("grok", "fast")).toBeNull();
    expect(modelForHost("opencode", "fast")).toBeNull();
    expect(modelForHost("copilot", "fast")).toBeNull();
    expect(modelForHost(undefined, "fast")).toBeNull();
  });

  it("maps standard tier (explainer/estimator) to sonnet / sol / helium and falls back to null", () => {
    expect(modelForHost("claude", "standard")).toBe("sonnet");
    expect(modelForHost("codex", "standard")).toBe("sol");
    expect(modelForHost("gemini", "standard")).toBe("helium");
    expect(modelForHost("antigravity", "standard")).toBe("helium");
    expect(modelForHost("cursor", "standard")).toBeNull();
    expect(modelForHost(undefined, "standard")).toBeNull();
  });

  it("builds structured routing summaries for compound MCP tools", () => {
    expect(modelRoutingSummary("fast", "codex")).toEqual({
      tier: "fast",
      by_host: { ...HARNESS_MODELS.fast, fallback: "calling_model" },
      recommended_model: "luna",
    });
    expect(modelRoutingSummary("standard", "cursor")).toEqual({
      tier: "standard",
      by_host: { ...HARNESS_MODELS.standard, fallback: "calling_model" },
      recommended_model: "calling_model",
    });
  });
});
