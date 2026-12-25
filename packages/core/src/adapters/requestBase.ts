import type { PathExpr } from "../recipe/helpers/const-strings.js";
import type { UrlAlt, UrlPart } from "./urlEval.js";

/**
 * The base of a request URL, read in one place for the built-in client rules and the `request` rules of a recipe
 * (spec section 9, "Bases of a request URL").
 *
 * A URL the code writes is a base followed by a path. The base is read when it is text (a literal, a `const`, an
 * imported `const`, a template or `+` of those); the call then names its path whole. A base that starts with a part that
 * is not text is one of two things:
 * - `env`: an environment read (`process.env.X`, `import.meta.env.X`). Its host is configured, so it is not known,
 *   and the text after it is the path of the call.
 * - `unread`: anything else (a call, a parameter, a name bound twice). Its value, host and path prefix, is not known.
 */
export type BaseLead = "env" | "unread";

/** A URL alternative as text (`:param` for a value known at run time) and what the linker needs to match it. */
export interface UrlText {
  text: string;
  /** Nothing in the text is unknown (an environment member or an unknown part inside it makes it false). */
  full: boolean;
  /** The alternative started with a base that is not text; `text` is what follows it. */
  lead?: BaseLead;
}

const ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i;

/** The more doubtful of two leads: `unread` over `env` over none. */
export function joinLeads(a: BaseLead | undefined, b: BaseLead | undefined): BaseLead | undefined {
  return a === "unread" || b === "unread" ? "unread" : (a ?? b);
}

const textOf = (parts: UrlPart[]): { text: string; full: boolean } => {
  let text = "";
  let full = true;
  for (const p of parts) {
    if (typeof p === "string") text += p;
    else {
      text += ":param";
      if (!("param" in p)) full = false;
    }
  }
  return { text, full };
};

/**
 * One alternative of an evaluated expression as URL text. `base`: the expression is the base of an instance (it may
 * be empty, or have no path after the environment member); otherwise it is a request URL, whose path must follow the
 * base. Null when no path can be read: a URL that starts with a part that is not text and is not followed by text
 * starting with `/`.
 */
export function urlText(alt: UrlAlt, base: boolean): UrlText | null {
  const [first, ...rest] = alt.parts;
  if (first === undefined) return base ? { text: "", full: true } : null;
  if (typeof first === "string") return textOf(alt.parts);
  const lead: BaseLead = "env" in first ? "env" : "unread";
  const next = rest[0];
  if (rest.length === 0) return base ? { text: "", full: true, lead } : null;
  if (typeof next !== "string" || !next.startsWith("/")) {
    // An instance base such as `${HOST}v1` has no path that can be told from the host.
    return base ? { text: "", full: true, lead: "unread" } : null;
  }
  return { ...textOf(rest), lead };
}

/**
 * The alternatives of an expression as URL texts, with the development default of an environment read taken out.
 * `process.env.API_URL ?? "http://localhost:3000"` has two alternatives; the second names a host that is only the
 * default of a development machine, so its origin is never the base. When what follows the origin is the path the
 * environment alternative has, the call has one alternative with the host unknown. When it differs (the default
 * carries a path prefix the environment value may not), neither prefix is known: the alternative is `unread`.
 */
export function urlTexts(alts: UrlAlt[], base: boolean): UrlText[] {
  const out: UrlText[] = [];
  const add = (t: UrlText) => {
    if (!out.some((o) => o.text === t.text && o.full === t.full && o.lead === t.lead)) out.push(t);
  };
  const texts = alts.map((a) => urlText(a, base));
  const hasEnv = texts.some((t) => t?.lead === "env");
  const stripped = (t: UrlText): UrlText | null => {
    const origin = ORIGIN.exec(t.text)?.[0];
    return hasEnv && origin !== undefined && t.lead === undefined
      ? { ...t, text: t.text.slice(origin.length) }
      : null;
  };
  const defaults = texts.flatMap((t) => (t ? [stripped(t)] : [])).filter((t) => t !== null);
  const sameAsDefault = (t: UrlText) => defaults.every((d) => d.text === t.text);
  for (const t of texts) {
    if (!t) continue;
    if (stripped(t)) continue;
    if (t.lead === "env" && !sameAsDefault(t)) add({ ...t, lead: "unread" });
    else add(t);
  }
  return out;
}

/**
 * What the recipe engine's path reader left in front of a path: nothing, an environment member written in place, or
 * a part it cannot read. The answer of `urlText` for the same expression, as far as the engine's reader goes.
 */
export function pathLead(expr: PathExpr): BaseLead | null {
  const first = expr[0];
  if (first === undefined || typeof first === "string") return null;
  return first.env === true ? "env" : "unread";
}
