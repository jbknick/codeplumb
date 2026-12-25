/** One finding of `codeplumb check`, in the shape every output format is made from. */
export interface CheckItem {
  /** SARIF rule id, `codeplumb/<check>`. */
  rule: string;
  /** The turn-end check: boundary, cycle, duplicate, suppression or undeclared-import; or forbid, size, policy, unchecked. */
  check: string;
  /** Repo-relative path, forward slashes. */
  path: string;
  /** 1-based; 1 when the finding has no line of its own. */
  line: number;
  /** The formatted finding as plain text. */
  message: string;
  /** Forbid findings: what to use instead (the rule's `use`), as cleaned text. */
  use?: string;
  /** Stable key (the catch-log key): the same finding has the same key across runs. */
  key: string;
  /** The key v0.15.0 gave a boundary finding (rule ids); a waiver under it still counts. Internal. */
  legacyKey?: string;
  /** The mode after the precision bar. Internal: the reports show `level`. */
  mode: "warn" | "block";
  /** `new` unless a baseline (`existing`) or a waiver (`waived`) covers the finding. */
  status: "new" | "existing" | "waived";
  /** Why a block was not applied, or why a waiver applies. */
  note?: string;
}

/** The report level: `error` for a new blocking finding, `note` for a waived one, else `warning`. */
export function levelOf(item: Pick<CheckItem, "mode" | "status">): "error" | "warning" | "note" {
  if (item.status === "waived") return "note";
  return item.mode === "block" && item.status === "new" ? "error" : "warning";
}

/** The rule ids of the SARIF `tool.driver.rules`, in a fixed order. */
export const SARIF_RULES: readonly { id: string; name: string; description: string }[] = [
  {
    id: "codeplumb/boundary",
    name: "boundary",
    description: "An edit adds a call or import from a boundary group into a group it does not list.",
  },
  { id: "codeplumb/cycle", name: "cycle", description: "The change closes a new file-level import cycle." },
  {
    id: "codeplumb/duplicate",
    name: "duplicate",
    description: "A new or changed function duplicates one that already exists.",
  },
  {
    id: "codeplumb/suppression",
    name: "suppression",
    description: "The change adds a lint or type suppression, or weakens a rule file or test.",
  },
  {
    id: "codeplumb/forbid",
    name: "forbid",
    description: "A change adds a line that a forbid rule of .codeplumb/rules.json matches.",
  },
  {
    id: "codeplumb/policy",
    name: "policy",
    description: "A pull request changes a policy file that the gate reads from the base.",
  },
  {
    id: "codeplumb/undeclared-import",
    name: "undeclared-import",
    description: "The change imports a package that no package.json declares.",
  },
  {
    id: "codeplumb/unchecked",
    name: "unchecked",
    description:
      "A source file the gate did not analyze: a changed one that is marked generated, minified by content or name, over 1 MB or a symbolic link, or files under an added ignore glob.",
  },
  {
    id: "codeplumb/size",
    name: "size",
    description: "A change makes a source file over the size limit larger, or pushes a file over it.",
  },
];

/** Percent-encodes each path segment (keeping `/`), so a space or `#` in a path stays a valid URI reference. */
const uriOf = (p: string): string => p.split("/").map(encodeURIComponent).join("/");

const SCHEMA_URI = "https://json.schemastore.org/sarif-2.1.0.json";

/** SARIF 2.1.0 for `items`: one run, `error` results for blocking findings and `warning` for the rest, locations repo-relative. Hand-written, no library. */
export function toSarif(items: readonly CheckItem[], version: string): object {
  return {
    $schema: SCHEMA_URI,
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "CodePlumb",
            version,
            informationUri: "https://github.com/jbknick/codeplumb",
            rules: SARIF_RULES.map((r) => ({
              id: r.id,
              name: r.name,
              shortDescription: { text: r.description },
            })),
          },
        },
        results: items.map((i) => ({
          ruleId: i.rule,
          ruleIndex: SARIF_RULES.findIndex((r) => r.id === i.rule),
          level: levelOf(i),
          message: {
            text: i.status === "waived" && i.note !== undefined ? `${i.message} (${i.note})` : i.message,
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: uriOf(i.path) },
                region: { startLine: Math.max(1, i.line) },
              },
            },
          ],
          partialFingerprints: { "codeplumb/v1": i.key },
          ...(i.use === undefined ? {} : { properties: { use: i.use } }),
        })),
      },
    ],
  };
}

/** SARIF for a run that failed open: one run with no results and a failed invocation, so an `--output` file stays valid. */
export function failedSarif(version: string, reason: string): object {
  const ok = toSarif([], version) as { runs: Record<string, unknown>[] };
  const run = ok.runs[0] ?? {};
  return {
    ...ok,
    runs: [
      {
        ...run,
        invocations: [
          {
            executionSuccessful: false,
            toolExecutionNotifications: [{ level: "error", message: { text: reason } }],
          },
        ],
      },
    ],
  };
}
