import type { CLOJURE_ID } from "./lang/clojure/ids.js";
import type { PACKS } from "./lang/packs/index.js";

export type Layer = "main" | "working";
/**
 * The language of a file or symbol (spec section 7): TypeScript (which includes TSX), the id of a registered language
 * pack, or Clojure, which has a module of its own.
 */
export type Lang = "typescript" | (typeof PACKS)[number]["id"] | typeof CLOJURE_ID;
export type SymbolKind =
  | "function"
  | "method"
  | "component"
  | "hook"
  | "class"
  | "type"
  | "interface"
  | "enum"
  | "const";
export interface SymbolRecord {
  id: string;
  fileId: string;
  name: string;
  kind: SymbolKind;
  /** Language of the file the symbol is in. */
  lang: Lang;
  exported: boolean;
  signature: string;
  startLine: number;
  endLine: number;
  loc: number;
  complexity: number;
  stmtCount: number;
  exactHash: string;
  /** Hash of the exact token stream with the symbol's own name as `$0` (spec section 17, #151); absent on rows from before schema v6. */
  renamedHash?: string;
  shapeHash: string;
  minhash: Uint32Array; // 64 permutations
  /** MinHash (64) of the near tier's literal-aware token stream (spec section 17); empty on rows from before schema v5. */
  nearMinhash?: Uint32Array;
  /** True for a symbol declared inside a body that has no name of its own (an anonymous class or enum-constant body); absent otherwise. */
  anonymous?: boolean;
}
export type EdgeKind =
  | "contains"
  | "imports"
  | "exports"
  | "calls"
  | "renders"
  | "uses_hook"
  | "extends"
  | "implements"
  | "references_type"
  | "references"
  | "depends_on"
  | "serves"
  | "handles"
  | "requests"
  | "reads"
  | "writes"
  | "similar_to";
/** The resolver that produced a `calls` edge: 1 the engine's name resolver, 2 a resolver that reads declared types, 3 flow heuristics. */
export type EdgeLevel = 1 | 2 | 3;
/**
 * One request a `requests` edge stands for, as the caller wrote it (spec section 9, "Bases of a request URL"): the
 * method, the path with query and fragment dropped (`:param` for a piece that is only known at run time), and `base`
 * when the URL's base was not read: `env` (an environment read, the host is not known) or `unread` (nothing is known of
 * the base). Absent `base` means the base was read as text. Stored on the edge (`edges.calls`), no host name, no URL.
 */
export interface EdgeCall {
  method: string;
  path: string;
  base?: "env" | "unread";
}
export interface EdgeRecord {
  src: string;
  dst: string;
  kind: EdgeKind;
  confidence: "high" | "low";
  count: number;
  evidence: string[];
  fileId: string;
  /** In memory only, never stored: the ids of the recipe rules whose emits made this edge (the recipe gate reads it). */
  rules?: string[];
  /** A `calls` edge from a language pack's resolver: the level that produced it (spec section 7). */
  level?: EdgeLevel;
  /** A `reads` / `writes` edge from a `query` text rule: the id of the text file that holds the statement (spec section 5). */
  textFileId?: string;
  /** Present, as `"scip"`, only on an edge written from a SCIP index (precise mode, spec section 11); absent on an inferred edge. */
  source?: "scip";
  /** A `requests` edge of a client rule: the requests it stands for (never on another kind of edge). */
  calls?: EdgeCall[];
  /** For `imports` edges: sorted distinct imported/re-exported names (`"*"`, `"default"`, or identifier names; `[]` for side-effect imports). */
  names?: string[];
}
/**
 * A node contributed by a framework adapter (routes, endpoints, middleware; tables and procedures later), stored in
 * `adapter_nodes` (spec section 9). `id` follows spec section 6 (`route:<ws>:<path>`, `ep:...`, `mw:...`), `ws` is the workspace id,
 * `fileId` the file the node was found in (it picks the layer in the effective view) and `data` is adapter-specific JSON.
 */
export interface AdapterNodeRecord {
  id: string;
  kind: string;
  ws: string | null;
  label: string;
  fileId: string;
  data: Record<string, unknown>;
  /** In memory only, never stored: the ids of the recipe rules whose emits made this node (the recipe gate reads it). */
  rules?: string[];
}
/** A candidate pattern site of one file (`recipe_sites`, spec section 9): not graph content. Lines are 1-based, inclusive. */
export interface RecipeSiteRecord {
  fileId: string;
  probe: string;
  shapeKey: string;
  /** The declared dependency the receiver comes from, or `local`. */
  dependency: string;
  startLine: number;
  endLine: number;
}

/** What one rule of the recipe did on a run (`recipe_rule_stats`). */
export interface RuleStatRecord {
  ruleId: string;
  matches: number;
  nodes: number;
  unreadable: number;
}

export interface FactSheet {
  contentKey: string;
  id: string;
  path: string;
  kind: SymbolKind;
  /** Display name of the symbol's language (`LanguageModule.label`: `TypeScript`, `Go`). */
  language: string;
  signature: string;
  doc: string | null;
  callees: string[];
  returnType: string | null;
  /** Host-written, never taken from the code: set only for a Go function named `init` (#372). */
  runsWhen?: string;
  body: string;
} // body trimmed to 1,500 chars
export interface Description {
  behavior: string;
  searchTerms: string[];
  nameFits: boolean;
  suggestedName?: string;
}

export type WorkspaceKind = "app" | "package" | "unknown";
export interface WorkspaceRecord {
  id: string;
  name: string;
  dir: string;
  kind: WorkspaceKind;
  frameworks: string[];
  deps: string[];
  exportsMap: ExportsEntry[] | null;
  main?: string;
  types?: string;
  /** Language module that found the workspace; set while indexing, not stored (absent means TypeScript). */
  lang?: Lang;
}
/** Flattened package.json `exports` entry ("import"/"types"/"default" conditions, first match). */
export interface ExportsEntry {
  subpath: string;
  target: string;
}
export interface FileRecord {
  id: string;
  path: string;
  /** Language of the file. */
  lang: Lang;
  workspaceId: string | null;
  contentHash: string;
  mtimeMs: number;
  deleted: boolean;
  /** Leading directive prologue strings (`"use client"`). Absent or empty means none; rows indexed before migration v3 have none until re-indexed. */
  directives?: string[];
  /** Lines of the file's text (`countLines`, as the size check counts them). Absent for a file whose text the indexer did not read. */
  lines?: number;
}
/** One row of `fts_symbols` (the symbol id is the key passed to `fts.upsert`). */
export interface FtsRow {
  nameTokens: string;
  suggestedName: string;
  path: string;
  behavior: string;
  searchTerms: string;
}

/** A symbol as produced by the parser: everything except the language and the hashing fields (the indexer fills those in). */
export type ParsedSymbol = Omit<
  SymbolRecord,
  "lang" | "exactHash" | "renamedHash" | "shapeHash" | "minhash" | "nearMinhash"
>;
