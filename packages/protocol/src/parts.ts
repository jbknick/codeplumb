import { gunzipSync, gzipSync } from "node:zlib";
import { assertNoSource } from "./guard.js";
import {
  type AdapterNode,
  type ChangeSet,
  ChangeSetRecordSchema,
  type Collision,
  type Edge,
  type EndpointRecord,
  type FileNode,
  type HealthMetrics,
  LIMITS,
  type MainRecord,
  MainRecordSchema,
  type MainSnapshot,
  type PartRecord,
  PartRecordSchema,
  type RadiusEntry,
  type RuleUse,
  type SymbolNode,
  type Workspace,
} from "./schemas.js";

/** The limits a server gives in its answer to the begin request. A client cuts its parts to them. */
export interface PartLimits {
  part_max_records: number;
  part_max_bytes: number;
}

/**
 * The limits a client cuts to when it cannot ask a server for its own (a dry run contacts none): 2,000 records and
 * 1 MiB per part. A server may give others in its answer to the begin request.
 */
export const DEFAULT_PART_LIMITS: PartLimits = { part_max_records: 2000, part_max_bytes: 1_048_576 };

const encoder = new TextEncoder();
const byId = <T extends { id: string }>(a: T, b: T): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function describe(record: PartRecord): string {
  if (record.t === "k") return `k ${record.a} ${record.b}`;
  if (record.t === "d") return "d health delta";
  if (record.t === "q") return "q drift counts";
  if (record.t === "l") return `l ${record.rule}`;
  if (record.t === "x") return `x ${record.side} ${record.method} /${record.segs.join("/")}`;
  return "id" in record ? `${record.t} ${record.id}` : `${record.t} ${record.from} -> ${record.to}`;
}

/** The order endpoint records are sent in: side, method, path, file id, then symbol id, so a resend is byte-identical. */
function sortedEndpoints(records: readonly EndpointRecord[]): EndpointRecord[] {
  const key = (r: EndpointRecord): string =>
    JSON.stringify([r.side, r.method, r.segs, r.file_id, r.symbol_id ?? "", r.base_unread === true]);
  return [...records].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/** The order rule-use records are sent in: by rule id (code units), so a resend is byte-identical. */
export function sortedRuleUses(records: readonly RuleUse[]): RuleUse[] {
  return [...records].sort((a, b) => (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
}

/** The order health scopes are sent and shown in: the repo, then its workspaces, then its groups. */
const SCOPE_ORDER = { repo: 0, workspace: 1, group: 2 } as const;

/** The keys of `HealthMetrics` in the order a record writes them, so the same numbers are always the same bytes. */
const METRIC_KEYS: readonly (keyof HealthMetrics)[] = [
  "functions",
  "dup_groups",
  "dup_functions",
  "dup_rate",
  "cross_out",
  "cross_in",
  "hubs",
  "max_fan_in",
  "avg_direct_consumers",
  "large_files",
  "max_file_lines",
];

/**
 * The records of a main snapshot in the order an upload sends them: workspaces, files, symbols, edges, adapter
 * nodes, each sorted by id (edges by `from`, `to`, `kind`), then the endpoint records (`x`, sorted by side, method, path, file id, symbol id), then the rule-use records (`l`, sorted by rule id), then, when `snapshot.health` is set, one `h` record per
 * health scope (by kind: repo, workspace, group; then by id), so a resend of the same cut is byte-identical.
 */
export function mainSnapshotRecords(snapshot: MainSnapshot): MainRecord[] {
  const edges = [...snapshot.edges].sort(
    (a: Edge, b: Edge) =>
      (a.from < b.from ? -1 : a.from > b.from ? 1 : 0) ||
      (a.to < b.to ? -1 : a.to > b.to ? 1 : 0) ||
      (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0),
  );
  return [
    ...[...snapshot.workspaces].sort(byId).map((r: Workspace) => ({ t: "w" as const, ...r })),
    ...[...snapshot.files].sort(byId).map((r: FileNode) => ({ t: "f" as const, ...r })),
    ...[...snapshot.symbols].sort(byId).map((r: SymbolNode) => ({ t: "s" as const, ...r })),
    ...edges.map((r) => ({ t: "e" as const, ...r })),
    ...[...snapshot.adapter_nodes].sort(byId).map((r: AdapterNode) => ({ t: "a" as const, ...r })),
    ...sortedEndpoints(snapshot.endpoints ?? []).map((r) => ({ t: "x" as const, ...r })),
    ...sortedRuleUses(snapshot.rule_uses ?? []).map((r) => ({ t: "l" as const, ...r })),
    ...[...(snapshot.health?.scopes ?? [])]
      .sort((a, b) => SCOPE_ORDER[a.kind] - SCOPE_ORDER[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((r) => ({
        t: "h" as const,
        kind: r.kind,
        id: r.id,
        // A key a scope does not carry (the two file-size numbers of an older or incomplete record) is left out.
        metrics: Object.fromEntries(
          METRIC_KEYS.filter((k) => r.metrics[k] !== undefined).map((k) => [k, r.metrics[k]]),
        ) as HealthMetrics,
      })),
  ];
}

/** The collisions a change set upload carries: the list in the engine's order, and the full count before the cut. */
export interface UploadCollisions {
  list: readonly Collision[];
  total: number;
}

/**
 * The records of a change set: the `c` record (everything but `repo`, `nodes` and `radius`), then the node ids
 * (sorted), then the radius entries (sorted by `hop`, then `id`). With `collisions` (only for a server that
 * `supports` the key `collisions`), the `c` record also carries `collisions_total` (at least the number of entries
 * sent) and a `k` record follows the radius for each of the first 50 entries, in the order given (the engine's order:
 * tier, then ids). Without it the records are exactly what they were before collisions existed. When `changeSet.endpoints` is set, one `x` record follows for each (sorted as in a main upload; only for a server that `supports` the key `endpoints`; a caller that must not send them leaves the field out; the `c` record never carries it), after the `k` records. When
 * `changeSet.health_delta` is set, one `d` record follows the others (only for a server that `supports` the key
 * `health`; a caller that must not send it leaves the field out). The `c` record never carries it. When `changeSet.drift_counts` is set, one `q` record follows the `d` record (only for a
 * server that `supports` the key `drift_counts`; a caller that must not send it leaves the field out).
 */
export function changeSetRecords(changeSet: ChangeSet, collisions?: UploadCollisions): PartRecord[] {
  const {
    nodes,
    radius,
    repo: _repo,
    health_delta: delta,
    drift_counts: drift,
    endpoints,
    ...header
  } = changeSet;
  const sortedRadius = [...radius].sort(
    (a: RadiusEntry, b: RadiusEntry) => a.hop - b.hop || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const sent = collisions === undefined ? [] : collisions.list.slice(0, LIMITS.collisions);
  return [
    {
      t: "c",
      ...header,
      ...(collisions === undefined ? {} : { collisions_total: Math.max(collisions.total, sent.length) }),
    },
    ...[...nodes].sort().map((id) => ({ t: "n" as const, id })),
    ...sortedRadius.map((r) => ({ t: "r" as const, ...r })),
    ...sent.map((k) => ({ t: "k" as const, ...k })),
    ...sortedEndpoints(endpoints ?? []).map((r) => ({ t: "x" as const, ...r })),
    ...(delta === undefined
      ? []
      : [
          {
            t: "d" as const,
            dup_added: delta.dup_added,
            dup_removed: delta.dup_removed,
            crossings_added: delta.crossings_added,
            radius_direct: delta.radius_direct,
            radius_potential: delta.radius_potential,
            radius_reachable: delta.radius_reachable,
            areas: [...delta.areas],
          },
        ]),
    ...(drift === undefined
      ? []
      : [{ t: "q" as const, month: drift.month, source: "ci" as const, rows: drift.rows }]),
  ];
}

function gzipLines(lines: string[]): Uint8Array {
  return new Uint8Array(gzipSync(lines.join("")));
}

/**
 * Cuts an ordered record list into gzipped NDJSON parts. A part holds at most `part_max_records` records and
 * `part_max_bytes` bytes of decompressed text (each line and its newline counted). Each part is gzipped on its own.
 * A part whose gzip is over `part_max_bytes` is cut in half. Throws, naming the record, when one record cannot fit an
 * empty part. An empty list gives no parts. Every record passes `assertNoSource` first, so a record that could carry
 * source throws `UploadRefused` before any part is compressed.
 */
export function splitIntoParts(records: readonly PartRecord[], limits: PartLimits): Uint8Array[] {
  const groups: { lines: string[]; records: PartRecord[] }[] = [];
  let current = { lines: [] as string[], records: [] as PartRecord[], bytes: 0 };
  for (const record of records) assertNoSource(record);
  for (const record of records) {
    const line = `${JSON.stringify(record)}\n`;
    const size = encoder.encode(line).length;
    if (size > limits.part_max_bytes) {
      throw new Error(
        `record too large for a part (${size} bytes, limit ${limits.part_max_bytes}): ${describe(record)}`,
      );
    }
    if (
      current.records.length > 0 &&
      (current.records.length + 1 > limits.part_max_records || current.bytes + size > limits.part_max_bytes)
    ) {
      groups.push(current);
      current = { lines: [], records: [], bytes: 0 };
    }
    current.lines.push(line);
    current.records.push(record);
    current.bytes += size;
  }
  if (current.records.length > 0) groups.push(current);

  const out: Uint8Array[] = [];
  const emit = (lines: string[], recs: PartRecord[]): void => {
    const body = gzipLines(lines);
    if (body.length <= limits.part_max_bytes) {
      out.push(body);
      return;
    }
    const first = recs[0];
    if (recs.length < 2 && first !== undefined) {
      throw new Error(`record does not fit a part once compressed: ${describe(first)}`);
    }
    const mid = Math.ceil(recs.length / 2);
    emit(lines.slice(0, mid), recs.slice(0, mid));
    emit(lines.slice(mid), recs.slice(mid));
  };
  for (const group of groups) emit(group.lines, group.records);
  return out;
}

/**
 * Reads one part: gunzips it (at most `maxBytes` decompressed when given) and checks every line with
 * `PartRecordSchema` (or, given `kind`, only the records of that kind of upload). Throws on a body that is not gzip, a line that is not JSON or a record that is not valid.
 */
export function decodePart(body: Uint8Array, maxBytes?: number, kind?: "main" | "change_set"): PartRecord[] {
  const text = gunzipSync(body, maxBytes === undefined ? {} : { maxOutputLength: maxBytes }).toString("utf8");
  const records: PartRecord[] = [];
  for (const [i, line] of text.split("\n").entries()) {
    if (line === "") continue;
    const schema =
      kind === "main" ? MainRecordSchema : kind === "change_set" ? ChangeSetRecordSchema : PartRecordSchema;
    const parsed = schema.safeParse(JSON.parse(line));
    if (!parsed.success) throw new Error(`record ${i + 1}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    records.push(parsed.data);
  }
  return records;
}
