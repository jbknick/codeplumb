import picomatch from "picomatch";
import { hasGeneratedHeader, looksMinified } from "../../ignore/signals.js";
import { parseSource } from "../../parse/index.js";
import { createResolver } from "../../resolve/index.js";
import type { SymbolKind } from "../../types.js";
import { detectWorkspaces } from "../../workspace/index.js";
import type { LanguageModule } from "../index.js";
import { typescriptEmbeddingText, typescriptStreams } from "./streams.js";

const KIND_LABELS: Record<SymbolKind, string> = {
  function: "function",
  method: "method",
  component: "component",
  hook: "hook",
  class: "class",
  type: "type",
  interface: "interface",
  enum: "enum",
  const: "const",
};

/** Committed framework and tooling output that is not source (spec section 5, per-language defaults). */
const SKIP_PATHS: readonly string[] = [
  "**/storybook-static/**",
  "**/.svelte-kit/**",
  "**/.nuxt/**",
  "**/.angular/**",
  "**/.docusaurus/**",
  "**/.parcel-cache/**",
];
const skip = picomatch([...SKIP_PATHS], { dot: true });

/** The TypeScript (and TSX) language module: oxc parser, npm workspaces, the oxc-based token walk. */
export const typescript: LanguageModule = {
  id: "typescript",
  label: "TypeScript",
  extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  skipPath: (p) => skip(p),
  skipHead: (head) => looksMinified(head) || hasGeneratedHeader(head),
  detectWorkspaces,
  isManifest: (p) => /(^|\/)(package\.json|project\.json|tsconfig[^/]*\.json|pnpm-workspace\.yaml)$/.test(p),
  unreusable: [],
  parseSource,
  createResolver,
  streams: typescriptStreams,
  embeddingText: typescriptEmbeddingText,
  factSheetHints: [],
  kindLabels: KIND_LABELS,
  thresholds: { exactMinStmts: 3, nearMinStmts: 6 },
};
