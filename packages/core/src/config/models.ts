export type ModelTier = "fast" | "standard";
export type KnownModelHost = "claude" | "codex" | "gemini" | "antigravity";

/**
 * Harness-specific model selection (spec section 5).
 * - `fast`: cheap background tasks (describer, recipe-author, recipe-reviewer, rule-reviewer, origin-explainer).
 * - `standard`: deeper reasoning tasks (explainer, overview, estimator).
 * Any host outside these falls back to the calling model (`null`).
 */
export const HARNESS_MODELS: Record<ModelTier, Record<KnownModelHost, string>> = {
  fast: {
    claude: "haiku",
    codex: "luna",
    gemini: "helium",
    antigravity: "helium",
  },
  standard: {
    claude: "sonnet",
    codex: "sol",
    gemini: "helium",
    antigravity: "helium",
  },
};

/** Maps a harness/client identifier (hook `--host`, MCP clientInfo name, etc.) to one of the known hosts. */
export function normalizeModelHost(raw: string | undefined): KnownModelHost | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (s === "") return undefined;
  if (s.includes("claude")) return "claude";
  if (s.includes("codex")) return "codex";
  if (s.includes("antigravity") || s === "agy") return "antigravity";
  if (s.includes("gemini")) return "gemini";
  return undefined;
}

/**
 * Model name to select for `host` and `tier`, or `null` when the host is not Claude, Codex, or Gemini/Antigravity
 * (meaning: fall back to the calling model).
 */
export function modelForHost(host: string | undefined, tier: ModelTier): string | null {
  const known = normalizeModelHost(host);
  return known ? HARNESS_MODELS[tier][known] : null;
}

export interface ModelRoutingSummary {
  tier: ModelTier;
  by_host: {
    claude: string;
    codex: string;
    gemini: string;
    antigravity: string;
    fallback: "calling_model";
  };
  recommended_model: string;
}

/** Structured model-routing payload returned by compound MCP workflow tools. */
export function modelRoutingSummary(tier: ModelTier, host?: string): ModelRoutingSummary {
  const table = HARNESS_MODELS[tier];
  return {
    tier,
    by_host: {
      claude: table.claude,
      codex: table.codex,
      gemini: table.gemini,
      antigravity: table.antigravity,
      fallback: "calling_model",
    },
    recommended_model: modelForHost(host, tier) ?? "calling_model",
  };
}
