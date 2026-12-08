// Deterministic mutations of a known-good recipe rule (issue #103, spec section 13). Each mutation is a PURE function
// of one rule: same rule in, same rule out, no input is changed, nothing is read from disk or the clock. A mutation
// returns `null` when it does not apply to the rule (the rule has no `constraints` to drop, no `files` glob, ...);
// that rule is then not part of the bad set for that kind.
// `move-repo` leaves the rule as it is: the harness runs it in a repository that does not use the stack.
export type Rule = Record<string, unknown>;

export const MUTATION_KINDS = [
  "widen-pattern",
  "drop-constraints",
  "swap-read-write",
  "wrong-capture",
  "widen-files",
  "drop-dependency",
  "move-repo",
] as const;
export type MutationKind = (typeof MUTATION_KINDS)[number];

export interface Mutation {
  kind: MutationKind;
  /** The mutated rule, or `null` when the mutation does not apply. */
  apply(rule: Rule): Rule | null;
  /** True when the harness runs the (unchanged) rule in a repository that does not use the rule's stack. */
  moveRepo?: true;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** A deep copy of plain JSON. */
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** The metavariable names ($NAME, not $$$NAME) that appear in a JSON value, sorted. */
export function metavars(v: unknown): string[] {
  const found = new Set<string>();
  for (const m of JSON.stringify(v).matchAll(/(?<!\$)\$([A-Z_][A-Z0-9_]*)/g)) found.add(m[1] as string);
  return [...found].sort();
}

/** Pattern widened to any call. */
export const ANY_CALL = "$FN($$$ARGS)";

const widenPattern: Mutation = {
  kind: "widen-pattern",
  apply(rule) {
    if (!isRecord(rule.rule)) return null;
    const out = clone(rule);
    out.rule = { pattern: ANY_CALL };
    return out;
  },
};

const dropConstraints: Mutation = {
  kind: "drop-constraints",
  apply(rule) {
    if (!isRecord(rule.constraints) || Object.keys(rule.constraints).length === 0) return null;
    const out = clone(rule);
    delete out.constraints;
    return out;
  },
};

const swapReadWrite: Mutation = {
  kind: "swap-read-write",
  apply(rule) {
    const kind = isRecord(rule.emit) ? rule.emit.kind : undefined;
    if (kind !== "read" && kind !== "write") return null;
    const out = clone(rule);
    (out.emit as Rule).kind = kind === "read" ? "write" : "read";
    return out;
  },
};

/** The emit fields whose capture a wrong choice changes. */
const CAPTURE_FIELDS = ["path", "table"] as const;

const wrongCapture: Mutation = {
  kind: "wrong-capture",
  apply(rule) {
    if (!isRecord(rule.emit)) return null;
    const emit = rule.emit;
    const field = CAPTURE_FIELDS.find(
      (f) => typeof emit[f] === "string" && /^\$[A-Z_][A-Z0-9_]*$/.test(emit[f]),
    );
    if (!field) return null;
    const current = (emit[field] as string).slice(1);
    // another capture of the same rule; the first by name that is not the current one
    const other = metavars(rule.rule).find((m) => m !== current);
    if (!other) return null;
    const out = clone(rule);
    (out.emit as Rule)[field] = `$${other}`;
    return out;
  },
};

const widenFiles: Mutation = {
  kind: "widen-files",
  apply(rule) {
    if (!Array.isArray(rule.files)) return null;
    if (rule.files.length === 1 && rule.files[0] === "**/*") return null;
    const out = clone(rule);
    out.files = ["**/*"];
    return out;
  },
};

const dropDependency: Mutation = {
  kind: "drop-dependency",
  apply(rule) {
    if (!isRecord(rule.when) || rule.when.dependency === undefined) return null;
    const out = clone(rule);
    const when = out.when as Rule;
    delete when.dependency;
    if (Object.keys(when).length === 0) delete out.when;
    return out;
  },
};

const moveRepo: Mutation = { kind: "move-repo", apply: (rule) => clone(rule), moveRepo: true };

export const MUTATIONS: readonly Mutation[] = [
  widenPattern,
  dropConstraints,
  swapReadWrite,
  wrongCapture,
  widenFiles,
  dropDependency,
  moveRepo,
];
