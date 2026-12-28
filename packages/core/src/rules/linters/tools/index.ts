import type { LintTool } from "../../schema.js";
import { biome } from "./biome.js";
import { clippy } from "./clippy.js";
import { cljKondo } from "./cljKondo.js";
import { eslint } from "./eslint.js";
import { golangciLint } from "./golangciLint.js";
import { oxlint } from "./oxlint.js";
import { ruff } from "./ruff.js";
import type { LintAdapter } from "./types.js";

export const LINT_ADAPTERS: Record<LintTool, LintAdapter> = {
  eslint,
  biome,
  oxlint,
  ruff,
  "golangci-lint": golangciLint,
  clippy,
  "clj-kondo": cljKondo,
};
