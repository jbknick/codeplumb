/**
 * The last check before an upload body leaves the process, or is printed by a dry run. `assertNoSource` walks any
 * JSON value and refuses one that could carry source code: a key named like the place source lives in, a `source`
 * that is not one of the three change set origins, or a string too long to be a name, path or one-sentence description.
 * It is a second line of defense behind the strict request schemas: it looks at the value that is about to be
 * written, not at what the schema was told to expect.
 */

/** Thrown by `assertNoSource`. `path` names the first offending field, for example `symbols[3].signature`. */
export class UploadRefused extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`upload refused: field ${path} may carry source`);
    this.name = "UploadRefused";
    this.path = path;
  }
}

import { DriftCountRowSchema, DriftMonthSchema, InstallIdSchema, MAX_STRING_LENGTH } from "./schemas.js";

/** Keys that are never allowed at any depth, compared after lower-casing and dropping `_` and `-`. */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "signature",
  "body",
  "text",
  "code",
  "snippet",
  "doc",
  "content",
  "contents",
  "factsheet",
]);

/** The only strings a `source` key may hold (the change set's own origin field). */
const SOURCE_VALUES: ReadonlySet<string> = new Set(["pr", "branch", "session"]);

/** Deeper than any payload of the protocol; a value this deep (or one that loops back on itself) is refused. */
const MAX_DEPTH = 32;

/** The keys of a drift counts payload (and of its `q` record), and of one of its rows. */
const DRIFT_KEYS: ReadonlySet<string> = new Set(["t", "month", "source", "install", "rows"]);
const DRIFT_ROW_KEYS: ReadonlySet<string> = new Set(["check", "group", "event", "count"]);

/**
 * A drift counts payload is an object whose `source` is `local` or `ci` (no other payload uses those values). It may
 * hold only the counts fields, and every row only the four row fields with valid values, so a path, a name or a user
 * id cannot ride along under any key.
 */
function assertDriftShape(value: object, path: string): void {
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!DRIFT_KEYS.has(key)) throw new UploadRefused(field(path, key));
  }
  if (record.t !== undefined && record.t !== "q") throw new UploadRefused(field(path, "t"));
  if (!DriftMonthSchema.safeParse(record.month).success) throw new UploadRefused(field(path, "month"));
  if (record.source === "local" && !InstallIdSchema.safeParse(record.install).success)
    throw new UploadRefused(field(path, "install"));
  if (record.source === "ci" && "install" in record) throw new UploadRefused(field(path, "install"));
  const rows = record.rows;
  if (!Array.isArray(rows)) throw new UploadRefused(field(path, "rows"));
  rows.forEach((row: unknown, i) => {
    const where = `${field(path, "rows")}[${i}]`;
    if (typeof row !== "object" || row === null || Array.isArray(row)) throw new UploadRefused(where);
    for (const key of Object.keys(row)) {
      if (!DRIFT_ROW_KEYS.has(key)) throw new UploadRefused(field(where, key));
    }
    if (!DriftCountRowSchema.safeParse(row).success) throw new UploadRefused(where);
  });
}

const isDriftPayload = (value: object): boolean => {
  const descriptor = Object.getOwnPropertyDescriptor(value, "source");
  const source: unknown = descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
  return source === "local" || source === "ci";
};

const normaliseKey = (key: string): string => key.toLowerCase().replace(/[_-]/g, "");

const shown = (key: string): string => (key.length > 80 ? `${key.slice(0, 80)}...` : key);
const field = (path: string, key: string): string => (path === "" ? shown(key) : `${path}.${shown(key)}`);

function walk(value: unknown, path: string, depth: number): void {
  const here = path === "" ? "$" : path;
  if (typeof value === "string") {
    if (value.length > MAX_STRING_LENGTH) throw new UploadRefused(here);
    return;
  }
  if (value === null || value === undefined || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new UploadRefused(here);
    return;
  }
  // bigint, symbol and function values have no JSON form (and a function could be a `toJSON`).
  if (typeof value !== "object") throw new UploadRefused(here);
  if (depth >= MAX_DEPTH) throw new UploadRefused(here);
  if (Array.isArray(value)) {
    // Only plain arrays: a subclass or an own `toJSON` could write something other than the elements.
    if (Object.getPrototypeOf(value) !== Array.prototype) throw new UploadRefused(here);
    for (const name of Object.getOwnPropertyNames(value)) {
      if (name !== "length" && !/^(0|[1-9]\d*)$/.test(name))
        throw new UploadRefused(`${path}.${shown(name)}`);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) throw new UploadRefused(here);
    for (let i = 0; i < value.length; i += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, i);
      const where = `${path}[${i}]`;
      if (descriptor === undefined) continue; // a hole is written as null
      // A getter could answer differently when the element is read again to be written.
      if (!("value" in descriptor)) throw new UploadRefused(where);
      walk(descriptor.value, where, depth + 1);
    }
    return;
  }
  // Only plain objects: a Map, a Buffer, a Date or a class instance can write something other than what it holds.
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new UploadRefused(here);
  const drift = isDriftPayload(value);
  for (const key of Object.keys(value)) {
    const where = field(path, key);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    // A getter could answer differently when the value is read again to be written.
    if (descriptor === undefined || !("value" in descriptor)) throw new UploadRefused(where);
    const normal = normaliseKey(key);
    if (key.length > MAX_STRING_LENGTH || FORBIDDEN_KEYS.has(normal)) throw new UploadRefused(where);
    const child: unknown = descriptor.value;
    if (normal === "source" && !drift && !(typeof child === "string" && SOURCE_VALUES.has(child))) {
      throw new UploadRefused(where);
    }
    walk(child, where, depth + 1);
  }
  // After the walk: every value below is known to be plain data, so the shape check reads no getter.
  if (drift) assertDriftShape(value, path);
}

/** Throws `UploadRefused` for the first field of `payload` that could carry source; returns when there is none. */
export function assertNoSource(payload: unknown): void {
  walk(payload, "", 0);
}
