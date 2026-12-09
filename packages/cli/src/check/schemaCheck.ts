/**
 * A minimal JSON Schema (draft-04) checker for the vendored SARIF 2.1.0 schema, used by tests only. It supports the
 * keywords that schema uses: type, properties, required, additionalProperties, enum, items, minItems, uniqueItems,
 * minimum, maximum, pattern, anyOf, oneOf and local `$ref`. `format` is not checked. Returns the errors found.
 */
type Schema = Record<string, unknown>;

const typeOf = (v: unknown): string =>
  v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;

function matches(type: string, v: unknown): boolean {
  const t = typeOf(v);
  return t === type || (type === "number" && t === "integer");
}

export function validateSchema(root: Schema, doc: unknown): string[] {
  const errors: string[] = [];
  const resolve = (ref: string): Schema => {
    if (!ref.startsWith("#/")) throw new Error(`unsupported $ref ${ref}`);
    let cur: unknown = root;
    for (const part of ref.slice(2).split("/")) cur = (cur as Schema)[part];
    return cur as Schema;
  };
  const check = (s: Schema, v: unknown, at: string): string[] => {
    const errs: string[] = [];
    if (typeof s.$ref === "string") return check(resolve(s.$ref), v, at);
    if (s.type !== undefined) {
      const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
      if (!types.some((t) => matches(t, v))) return [`${at}: expected ${types.join("|")}, got ${typeOf(v)}`];
    }
    if (Array.isArray(s.enum) && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(v)))
      errs.push(`${at}: not one of ${JSON.stringify(s.enum)}`);
    if (typeof v === "number") {
      if (typeof s.minimum === "number" && v < s.minimum) errs.push(`${at}: below minimum ${s.minimum}`);
      if (typeof s.maximum === "number" && v > s.maximum) errs.push(`${at}: above maximum ${s.maximum}`);
    }
    if (typeof v === "string" && typeof s.pattern === "string" && !new RegExp(s.pattern).test(v))
      errs.push(`${at}: does not match ${s.pattern}`);
    if (Array.isArray(v)) {
      if (typeof s.minItems === "number" && v.length < s.minItems)
        errs.push(`${at}: fewer than ${s.minItems} items`);
      if (s.uniqueItems === true && new Set(v.map((x) => JSON.stringify(x))).size !== v.length)
        errs.push(`${at}: items are not unique`);
      if (s.items !== undefined && !Array.isArray(s.items))
        for (const [i, x] of v.entries()) errs.push(...check(s.items as Schema, x, `${at}/${i}`));
    }
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const props = (s.properties ?? {}) as Record<string, Schema>;
      for (const r of (s.required ?? []) as string[]) if (!(r in o)) errs.push(`${at}: missing ${r}`);
      for (const [k, x] of Object.entries(o)) {
        const p = props[k];
        if (p !== undefined) errs.push(...check(p, x, `${at}/${k}`));
        else if (s.additionalProperties === false) errs.push(`${at}: unexpected property ${k}`);
        else if (typeof s.additionalProperties === "object" && s.additionalProperties !== null)
          errs.push(...check(s.additionalProperties as Schema, x, `${at}/${k}`));
      }
    }
    if (Array.isArray(s.anyOf) && !s.anyOf.some((a) => check(a as Schema, v, at).length === 0))
      errs.push(`${at}: matches none of anyOf`);
    if (Array.isArray(s.oneOf)) {
      const n = s.oneOf.filter((a) => check(a as Schema, v, at).length === 0).length;
      if (n !== 1) errs.push(`${at}: matches ${n} of oneOf`);
    }
    return errs;
  };
  errors.push(...check(root, doc, "#"));
  return errors;
}
