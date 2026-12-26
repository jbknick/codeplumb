/** Numbers for one scope (the repo, a workspace or a group). Counts are integers; rates and means have 4 decimals. */
export interface HealthMetrics {
  /** Function-like symbols in the scope, outside tests, fixtures and generated code. */
  functions: number;
  /** Duplicate groups (exact and near tiers) with at least one member in the scope. */
  dup_groups: number;
  /** Members of those groups that are functions of the scope. */
  dup_functions: number;
  /** `dup_functions / functions`; 0 when the scope has no function. */
  dup_rate: number;
  /** Uses that leave the scope. */
  cross_out: number;
  /** Uses that enter the scope. */
  cross_in: number;
  /** Functions of the scope with a fan-in above the hub cutoff. */
  hubs: number;
  /** The largest fan-in of a function of the scope. */
  max_fan_in: number;
  /** Mean fan-in over the functions of the scope. */
  avg_direct_consumers: number;
  /** Counted files of the scope with more lines than the size limit (`size.maxLines`, default 600). */
  large_files?: number;
  /** The line count of the largest counted file of the scope; 0 when it has none. */
  max_file_lines?: number;
}

export interface HealthScope {
  kind: "repo" | "workspace" | "group";
  id: string;
  metrics: HealthMetrics;
}

export interface HealthSnapshot {
  repo: string;
  /** The commit the index was taken at. */
  sha: string;
  /** The committer date of `sha` in UTC, `YYYY-MM-DDTHH:MM:SSZ`. */
  committed_at: string;
  scopes: HealthScope[];
}

/** What a pull request changes in health terms; the wire form is `HealthDelta` of `@codeplumb/protocol`. */
export type { HealthDelta } from "@codeplumb/protocol";

/**
 * The file-size numbers of one scope, the two optional keys of `HealthMetrics`. A scope with a counted file whose line
 * count is not recorded has none (see `computeFileSizes`).
 */
export interface FileSizeMetrics {
  large_files: number;
  max_file_lines: number;
}
