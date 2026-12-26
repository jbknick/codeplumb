import {
  ENDPOINT_METHODS,
  ENDPOINT_PARAM,
  type EndpointRecord,
  EndpointRecordSchema,
  LIMITS,
} from "@codeplumb/protocol";
import type { AdapterNodeRecord, EdgeRecord } from "../types.js";

/**
 * The endpoint records of an upload (`x`, spec section 20, "Endpoint records and the cross-repo lookup"): what the
 * repository serves (one per endpoint node with a method and a path) and what it requests (one per request with a
 * readable path), as a method and the path split into segments, a parameter written `{}`. Pure functions of the index
 * rows, which hold names, paths and ids and never source text. Nothing here sends a request.
 */

/** Records that were left out, by reason. `no_literal` is the one the dry-run summary is asked to count. */
export interface EndpointDrops {
  /** A path with no literal segment (`/:id`, `/`): it would match everything. */
  no_literal: number;
  /** A path that starts like a scheme, user-info or a host name (the segments say where the request goes). */
  host_like: number;
  /** A method that is not one the protocol knows (`PURGE`, `TRACE`). */
  method: number;
  /** A path the protocol's segment rules refuse: a character it excludes, a segment over 100 characters, over 32 segments, too many optional parameters. */
  invalid: number;
}

export const noEndpointDrops = (): EndpointDrops => ({ no_literal: 0, host_like: 0, method: 0, invalid: 0 });

export const totalEndpointDrops = (d: EndpointDrops): number =>
  d.no_literal + d.host_like + d.method + d.invalid;

/** A path with at most this many optional parameters is written out (2 to the power of them records). */
const MAX_OPTIONAL = 3;

const METHODS = new Set<string>(ENDPOINT_METHODS);
/** The method words an index holds for "any method". */
const ANY_METHOD = new Set(["ALL", "ANY", "*"]);

/**
 * The protocol method of an index method: upper-cased, `ALL` (the index's any-method marker, also `ANY` and `*`) is
 * `*`, a method the protocol knows is kept, anything else (`PURGE`, `TRACE`, `CONNECT`) is null.
 */
export function endpointMethod(method: string): string | null {
  const m = method.trim().toUpperCase();
  if (ANY_METHOD.has(m)) return "*";
  return METHODS.has(m) ? m : null;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:$/i;
const USER_INFO = /^[^@]+@/;
/** A host name written as a path's first segment: dotted labels and an alphabetic top level (`api.example.com`). */
const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const PORT = /:\d+$/;
const IPV6 = /^\[[0-9a-f]*:[0-9a-f:.]*\](?::\d+)?$/i;

/**
 * Whether the first segment of a path names where a request goes, not a part of the path: a scheme (`https:`),
 * user-info (`user:pass@host`), a host name with a port (`localhost:3000`, `api.example.com:8443`), an IPv4 or IPv6
 * address, or a dotted host name (`api.example.com`) that is followed by more path.
 *
 * A dotted first segment on its own is a path (`/swagger.json`, `/robots.txt`), so it needs a second segment, and its
 * top level must be letters only: `/v1.2/users` and `/api.v2/users` are not host names. It wrongly drops a route whose
 * first segment is a file-like name with more path below it (`/openapi.json/x`, `/example.com/stats`), and it keeps
 * a host name written with a digit in its top level.
 */
export function looksLikeHost(first: string, segments: number): boolean {
  if (SCHEME.test(first) || USER_INFO.test(first) || IPV6.test(first)) return true;
  if (PORT.test(first) && /^[^:]+:\d+$/.test(first)) return true;
  if (segments < 2) return false;
  return IPV4.test(first) || HOST_NAME.test(first);
}

/**
 * A segment as a parameter or a literal, and whether it may be left out. On the `calls` side the only parameter is
 * what the clients adapter writes for a piece known at run time (`:param`, a segment starting with `:`, or text
 * holding `:param`); every other segment is a literal, sent as written. On the `serves` side the framework forms are
 * parameters: `:id`, `:id(\\d+)`, `{id}`, `$id`, `[id]`, `[...rest]`, `*`, `*name`, a segment that mixes one of these
 * with text (`:id.json`, `@{id}`, `[id].json`), and the optional forms (`:id?`, `{id}?`, `*name?`, `[[...slug]]`,
 * TanStack `{-$id}`).
 */
function segmentOf(raw: string, serves: boolean): { seg: string; optional: boolean } {
  if (!serves) {
    return { seg: raw.startsWith(":") || raw.includes(":param") ? ENDPOINT_PARAM : raw, optional: false };
  }
  let optional = false;
  let s = raw;
  if (/^\[\[[^\]]+\]\]$/.test(s) || /^\{-\$[^{}]*\}$/.test(s)) optional = true;
  else if (/^(?::.*|\*.*|\{[^{}]*\})\?$/.test(s)) {
    optional = true;
    s = s.slice(0, -1);
  }
  const param =
    optional ||
    s.startsWith(":") ||
    s.startsWith("$") ||
    s.includes("${") ||
    s.includes("{") ||
    s.includes("}") ||
    s.includes("*") ||
    (s.includes("[") && s.includes("]")) ||
    (s.includes("(") && s.includes(")"));
  return { seg: param ? ENDPOINT_PARAM : s, optional };
}

/**
 * A path as the segment lists it stands for: one, or two for each optional parameter (with it and without it); or why
 * it gives none. `serves` is true for a route (cut at `#` only, since a `?` ends an optional parameter there; a whole segment `(name)` of letters, digits, `_` and `-` is taken for a Next.js route group, which is no URL segment, and is removed), false for a request path (cut at `?` and `#`). A segment is
 * cut at `;` (a matrix parameter). A path that starts with two slashes or backslashes is protocol-relative, so the
 * host would be its first segment: dropped as host-like. A path that starts like a scheme (`https:`) is dropped as host-like, and any other path that does not start with `/` as invalid.
 * Nothing is lower-cased and no parameter name is kept.
 */
export function pathSegments(
  path: string,
  serves: boolean,
): { segs: string[][] } | { drop: keyof EndpointDrops } {
  const cut = path.search(serves ? /#/ : /[?#]/);
  const text = cut < 0 ? path : path.slice(0, cut);
  if (/^[/\\]{2}/.test(text)) return { drop: "host_like" };
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return { drop: "host_like" };
  if (!text.startsWith("/")) return { drop: "invalid" };
  const raw = text
    .split("/")
    .map((p) => {
      const semi = p.indexOf(";");
      return semi < 0 ? p : p.slice(0, semi);
    })
    .filter((p) => p !== "" && !(serves && /^\([A-Za-z0-9_-]+\)$/.test(p)));
  const first = raw[0];
  if (first !== undefined && looksLikeHost(first, raw.length)) return { drop: "host_like" };
  const parts = raw.map((p) => segmentOf(p, serves));
  const optionals = parts.filter((p) => p.optional).length;
  if (optionals > MAX_OPTIONAL) return { drop: "invalid" };
  let variants: string[][] = [[]];
  for (const p of parts) {
    variants = p.optional ? variants.flatMap((v) => [v, [...v, p.seg]]) : variants.map((v) => [...v, p.seg]);
  }
  return { segs: variants };
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The lowest symbol id of the handlers of each endpoint (`handles` edges), for the `symbol_id` of a `serves` record. */
function handlersOf(edges: readonly EdgeRecord[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of edges) {
    if (e.kind !== "handles" || !e.dst.startsWith("sym:")) continue;
    const known = out.get(e.src);
    if (known === undefined || cmp(e.dst, known) < 0) out.set(e.src, e.dst);
  }
  return out;
}

/** The method and path of a gap record's label (`GET /users/:param`); null for a label without a path. */
function labelCall(label: string): { method: string; path: string } | null {
  const m = /^([A-Za-z]+|\*) (\/.*)$/.exec(label);
  return m === null ? null : { method: m[1] as string, path: m[2] as string };
}

export interface EndpointRecords {
  records: EndpointRecord[];
  drops: EndpointDrops;
  /** One line when the records are over the limit and none are sent. */
  warning?: string;
}

/**
 * The endpoint records of the rows given, which the caller has cut to the repository (and, for a change set, to the
 * files the change touches). `serves`: an `endpoint` node with a string `data.method` and `data.path` (an rpc or a
 * server function has no path and gives none), `file_id` the node's file and `symbol_id` its lowest handler.
 * `calls`: each call a `requests` edge keeps (`calls`: the path as the caller wrote it, not the endpoint's) and each
 * `client_call` node with reason `no_endpoint` or `ambiguous` and a path in its label; `file_id` is the file of the
 * call, `symbol_id` the calling symbol or null for module-level code, and `base_unread: true` is set exactly when the
 * call's base was not read (`edge.calls[].base` or `node.data.base`, which `env` and `unread` both mean). A call whose
 * URL has no readable path (`dynamic_url`, `external_url`) gives none. Records are unique and sorted by side, method,
 * segments, file id and symbol id. Over `limit` records, none are returned and `warning` names the limit.
 */
export function buildEndpointRecords(
  nodes: readonly AdapterNodeRecord[],
  edges: readonly EdgeRecord[],
  limit: { name: "endpoint_records" | "endpoint_records_change_set" },
): EndpointRecords {
  const drops = noEndpointDrops();
  const found = new Map<string, { record: Omit<EndpointRecord, "base_unread">; unread: boolean }>();
  const add = (
    side: "serves" | "calls",
    method: string,
    path: string,
    fileId: string,
    symbolId: string | null,
    baseUnread: boolean,
  ): void => {
    const m = endpointMethod(method);
    if (m === null) {
      drops.method += 1;
      return;
    }
    const split = pathSegments(path, side === "serves");
    if ("drop" in split) {
      drops[split.drop] += 1;
      return;
    }
    for (const segs of split.segs) {
      if (!segs.some((s) => s !== ENDPOINT_PARAM)) {
        drops.no_literal += 1;
        continue;
      }
      const record = { side, method: m, segs, file_id: fileId, symbol_id: symbolId };
      const checked = EndpointRecordSchema.safeParse(record);
      if (!checked.success) {
        drops.invalid += 1;
        continue;
      }
      // One record per key; the marker stays only when every call behind the key had a base that was not read.
      const key = JSON.stringify(record);
      const known = found.get(key);
      found.set(key, {
        record: checked.data,
        unread: (known?.unread ?? true) && baseUnread && side === "calls",
      });
    }
  };

  const handler = handlersOf(edges);
  for (const n of nodes) {
    if (n.kind === "endpoint") {
      const { method, path } = n.data;
      if (typeof method === "string" && typeof path === "string" && n.fileId !== "") {
        add("serves", method, path, n.fileId, handler.get(n.id) ?? null, false);
      }
    } else if (n.kind === "client_call") {
      const reason = n.data.reason;
      if ((reason !== "no_endpoint" && reason !== "ambiguous") || n.fileId === "") continue;
      const call = labelCall(n.label);
      if (call === null) continue;
      const caller = n.data.caller;
      add(
        "calls",
        call.method,
        call.path,
        n.fileId,
        typeof caller === "string" && caller.startsWith("sym:") ? caller : null,
        n.data.base === "env" || n.data.base === "unread",
      );
    }
  }
  for (const e of edges) {
    if (e.kind !== "requests" || e.calls === undefined) continue;
    for (const c of e.calls) {
      add("calls", c.method, c.path, e.fileId, e.src.startsWith("sym:") ? e.src : null, c.base !== undefined);
    }
  }

  const records: EndpointRecord[] = [...found.values()]
    .map(({ record, unread }) => (unread ? { ...record, base_unread: true as const } : record))
    .sort((a, b) => {
      const key = (r: EndpointRecord): string =>
        JSON.stringify([r.side, r.method, r.segs, r.file_id, r.symbol_id ?? "", r.base_unread === true]);
      return cmp(key(a), key(b));
    });
  const max = LIMITS[limit.name];
  if (records.length > max) {
    return {
      records: [],
      drops,
      warning: `endpoints: ${records.length} records is over the limit of ${max} (LIMITS.${limit.name}); none sent`,
    };
  }
  return { records, drops };
}
