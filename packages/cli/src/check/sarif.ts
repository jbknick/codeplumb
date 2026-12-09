/** One finding of `codeplumb check`, in the shape every output format is made from. */
export interface CheckItem {
  /** SARIF rule id, `codeplumb/<check>`. */
  rule: string;
  /** The turn-end check: boundary, cycle, duplicate, suppression or undeclared-import. */
  check: string;
  /** Repo-relative path, forward slashes. */
  path: string;
  /** 1-based; 1 when the finding has no line of its own. */
  line: number;
  /** The formatted finding as plain text. */
  message: string;
  /** Stable key (the catch-log key): the same finding has the same key across runs. */
  key: string;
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
    id: "codeplumb/undeclared-import",
    name: "undeclared-import",
    description: "The change imports a package that no package.json declares.",
  },
];

/** Percent-encodes each path segment (keeping `/`), so a space or `#` in a path stays a valid URI reference. */
const uriOf = (p: string): string => p.split("/").map(encodeURIComponent).join("/");

const SCHEMA_URI = "https://json.schemastore.org/sarif-2.1.0.json";

/** SARIF 2.1.0 for `items`: one run, `level: warning` results, locations repo-relative. Hand-written, no library. */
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
          level: "warning",
          message: { text: i.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: uriOf(i.path) },
                region: { startLine: Math.max(1, i.line) },
              },
            },
          ],
          partialFingerprints: { "codeplumb/v1": i.key },
        })),
      },
    ],
  };
}
