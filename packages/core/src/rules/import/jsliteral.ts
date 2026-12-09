/**
 * A static reader for the object and array literals in JS config files. It never runs the file: it scans the text
 * and builds plain values. Anything that is not a literal (identifiers, calls, spreads, `require(...)`) reads as
 * `undefined` and is skipped, so one dynamic entry does not lose the literal ones around it.
 */

const MAX_DEPTH = 40;
const IDENT = /[A-Za-z0-9_$]/;

/** Thrown inside the reader when a loop makes no progress or the step budget is spent; never leaves this file. */
class ReaderAbort extends Error {}

class Reader {
  pos = 0;
  private steps = 0;
  private readonly budget: number;
  constructor(readonly text: string) {
    this.budget = 4 * text.length + 1000;
  }

  /** Counts one loop iteration; the parse aborts once it has spent about four steps per character. */
  private tick(): void {
    if (++this.steps > this.budget) throw new ReaderAbort("step budget exceeded");
  }

  private ch(): string {
    return this.text.charAt(this.pos);
  }

  skipWs(): void {
    for (;;) {
      this.tick();
      const c = this.ch();
      if (c === "") return;
      if (/\s/.test(c)) this.pos++;
      else if (c === "/" && this.text.charAt(this.pos + 1) === "/") {
        while (this.pos < this.text.length && this.ch() !== "\n") {
          this.tick();
          this.pos++;
        }
      } else if (c === "/" && this.text.charAt(this.pos + 1) === "*") {
        const end = this.text.indexOf("*/", this.pos + 2);
        this.pos = end < 0 ? this.text.length : end + 2;
      } else return;
    }
  }

  /** Skips one expression: to the next `,` or closer at depth 0, honouring strings, comments and brackets. */
  skipExpr(): void {
    let depth = 0;
    while (this.pos < this.text.length) {
      this.tick();
      const c = this.ch();
      if (c === '"' || c === "'" || c === "`") this.readString();
      else if (
        c === "/" &&
        (this.text.charAt(this.pos + 1) === "/" || this.text.charAt(this.pos + 1) === "*")
      ) {
        this.skipWs();
      } else if (c === "(" || c === "[" || c === "{") {
        depth++;
        this.pos++;
      } else if (c === ")" || c === "]" || c === "}") {
        if (depth === 0) return;
        depth--;
        this.pos++;
      } else if (c === "," && depth === 0) return;
      else this.pos++;
    }
  }

  readString(): string | undefined {
    const q = this.ch();
    const start = this.pos;
    this.pos++;
    let out = "";
    let dynamic = false;
    while (this.pos < this.text.length) {
      this.tick();
      const c = this.ch();
      if (c === "\\") {
        const n = this.text.charAt(this.pos + 1);
        out += n === "n" ? "\n" : n === "t" ? "\t" : n;
        this.pos += 2;
      } else if (c === q) {
        this.pos++;
        return dynamic || (q === "`" && out.includes("${")) ? undefined : out;
      } else if (q === "`" && c === "$" && this.text.charAt(this.pos + 1) === "{") {
        dynamic = true;
        let depth = 0;
        while (this.pos < this.text.length) {
          this.tick();
          const d = this.ch();
          this.pos++;
          if (d === "{") depth++;
          else if (d === "}" && --depth === 0) break;
        }
      } else {
        out += c;
        this.pos++;
      }
      if (this.pos - start > 200_000) break;
    }
    return undefined;
  }

  private readRegex(): string | undefined {
    this.pos++;
    let out = "";
    let inClass = false;
    while (this.pos < this.text.length) {
      this.tick();
      const c = this.ch();
      if (c === "\n") return undefined;
      if (c === "\\") {
        out += c + this.text.charAt(this.pos + 1);
        this.pos += 2;
        continue;
      }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) {
        this.pos++;
        while (/[a-z]/.test(this.ch())) {
          this.tick();
          this.pos++;
        }
        return out;
      }
      out += c;
      this.pos++;
    }
    return undefined;
  }

  private ident(): string {
    const start = this.pos;
    while (this.pos < this.text.length && IDENT.test(this.ch())) {
      this.tick();
      this.pos++;
    }
    return this.text.slice(start, this.pos);
  }

  value(depth = 0): unknown {
    this.skipWs();
    const c = this.ch();
    if (depth > MAX_DEPTH) {
      this.skipExpr();
      return undefined;
    }
    const startPos = this.pos;
    let v: unknown;
    let ok = true;
    if (c === "{") v = this.object(depth);
    else if (c === "[") v = this.array(depth);
    else if (c === '"' || c === "'" || c === "`") v = this.readString();
    else if (c === "/") v = this.readRegex();
    else if (/[0-9.-]/.test(c)) {
      const m = /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(this.text.slice(this.pos, this.pos + 40));
      if (m) {
        this.pos += m[0].length;
        v = Number(m[0]);
      } else ok = false;
    } else if (IDENT.test(c)) {
      const word = this.ident();
      if (word === "true") v = true;
      else if (word === "false") v = false;
      else if (word === "null") v = null;
      else ok = false;
    } else ok = false;
    // A value that goes on (`a.b`, `f(x)`, `x as T`, `[..].concat(..)`) is an expression, not a literal.
    this.skipWs();
    const next = this.ch();
    if (
      !ok ||
      !(next === "," || next === "}" || next === "]" || next === ")" || next === "" || next === ";")
    ) {
      this.pos = startPos;
      this.skipExpr();
      return undefined;
    }
    return v;
  }

  private object(depth: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    this.pos++;
    let last = -1;
    for (;;) {
      this.tick();
      // Every pass must move on; a closer the object cannot use (`)` or `]`) would otherwise loop forever.
      if (this.pos === last) throw new ReaderAbort("no progress in object");
      last = this.pos;
      this.skipWs();
      const c = this.ch();
      if (c === "") return out;
      if (c === "}") {
        this.pos++;
        return out;
      }
      if (c === ",") {
        this.pos++;
        continue;
      }
      let key: string | undefined;
      if (c === '"' || c === "'") key = this.readString();
      else if (c === "[") {
        this.skipExpr();
        if (this.ch() === "]") this.pos++;
      } else if (IDENT.test(c)) key = this.ident();
      else {
        this.skipExpr();
        continue;
      }
      this.skipWs();
      if (this.ch() === ":" && key !== undefined) {
        this.pos++;
        const v = this.value(depth + 1);
        if (key !== "__proto__") out[key] = v;
      } else this.skipExpr(); // shorthand `{ a }`, method, spread or computed key: not a literal
    }
  }

  private array(depth: number): unknown[] {
    const out: unknown[] = [];
    this.pos++;
    let last = -1;
    for (;;) {
      this.tick();
      if (this.pos === last) throw new ReaderAbort("no progress in array");
      last = this.pos;
      this.skipWs();
      const c = this.ch();
      if (c === "") return out;
      if (c === "]") {
        this.pos++;
        return out;
      }
      if (c === ",") {
        this.pos++;
        continue;
      }
      const before = this.pos;
      out.push(this.value(depth + 1));
      if (this.pos === before) throw new ReaderAbort("no progress in array");
    }
  }
}

/** Runs a read; a malformed or runaway input gives `undefined` and one warning instead of a hang. */
function guarded<T>(f: () => T, onWarn?: (w: string) => void): T | undefined {
  try {
    return f();
  } catch (e) {
    if (!(e instanceof ReaderAbort)) throw e;
    onWarn?.(`config literal not readable (${e.message}), needs manual import`);
    return undefined;
  }
}

/** Parses the literal starting at `offset` (the first `{` or `[`). */
export function parseLiteralAt(text: string, offset: number, onWarn?: (w: string) => void): unknown {
  const r = new Reader(text);
  r.pos = offset;
  return guarded(() => r.value(), onWarn);
}

/** Arguments of the call whose `(` is at `offset`, as an array of literal values (non-literals are `undefined`). */
function parseArgsAt(text: string, offset: number, onWarn?: (w: string) => void): unknown[] {
  const r = new Reader(text);
  r.pos = offset + 1;
  const out: unknown[] = [];
  guarded(() => {
    for (let n = 0; n < 200; n++) {
      r.skipWs();
      const c = text.charAt(r.pos);
      if (c === "" || c === ")") break;
      if (c === ",") {
        r.pos++;
        continue;
      }
      const before = r.pos;
      out.push(r.value());
      if (r.pos === before) r.pos++;
    }
  }, onWarn);
  return out;
}

function rootAt(
  text: string,
  offset: number,
  onWarn?: (w: string) => void,
  seen = new Set<string>(),
): unknown {
  const r = new Reader(text);
  r.pos = offset;
  let aborted = false;
  guarded(
    () => r.skipWs(),
    (w) => {
      aborted = true;
      onWarn?.(w);
    },
  );
  if (aborted) return undefined;
  const c = text.charAt(r.pos);
  if (c === "{" || c === "[") return parseLiteralAt(text, r.pos, onWarn);
  const m = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/.exec(text.slice(r.pos, r.pos + 200));
  if (!m) return undefined;
  const after = r.pos + m[0].length;
  if (text.charAt(after) === "(") {
    const args = parseArgsAt(text, after, onWarn);
    return args.length === 1 ? args[0] : args;
  }
  if (m[0].includes(".") || seen.has(m[0])) return undefined;
  seen.add(m[0]);
  const decl = new RegExp(
    `(?:const|let|var)\\s{1,50}${m[0].replace(/[\\$]/g, "\\$&")}\\s{0,50}(?::[^=\\n]{0,200})?=`,
  ).exec(text);
  return decl ? rootAt(text, decl.index + decl[0].length, onWarn, seen) : undefined;
}

/**
 * The value a JS config file exports, read statically: `module.exports = ...`, `export default ...` or
 * `exports.default = ...`; a wrapper call (`defineConfig({...})`) gives its argument, a name gives that name's
 * top-level `const`. `undefined` when no export is found or it is not a literal.
 */
export function exportedLiteral(text: string, onWarn?: (w: string) => void): unknown {
  const m = /(?:module\.exports\s*=|export\s+default|exports\.default\s*=)/.exec(text);
  if (!m) return undefined;
  return rootAt(text, m.index + m[0].length, onWarn);
}
