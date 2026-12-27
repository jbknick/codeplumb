/**
 * What one tool call of a session searched for. Pure functions: nothing here reads a file or writes anything.
 *
 * A Bash call is a search call when it runs `grep` or `rg` as one simple command: no pipe, `;`, `&&`, `||`, `&`,
 * second line, subshell or command substitution (redirections and variable assignments are allowed). Counting only
 * simple commands is a choice of scope. A call that runs them any other way is counted beside the share, not in it.
 */

/** A pattern that is one plain identifier. */
export const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const SEARCH_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg"]);

interface Segment {
  words: string[];
  /** True when the segment reads the output of the one before it through a pipe. */
  piped: boolean;
}

export interface Shell {
  segments: Segment[];
  /** False when the command is anything but one simple command. */
  simple: boolean;
}

/** Splits a command line into its commands: quotes, escapes, operators, redirections and comments. No expansion. */
export function parseShell(command: string): Shell {
  const segments: Segment[] = [];
  let words: string[] = [];
  let word: string | undefined;
  let piped = false;
  let simple = true;
  let redirect = false;
  const endWord = (): void => {
    if (word === undefined) return;
    if (redirect) redirect = false;
    else words.push(word);
    word = undefined;
  };
  const endSegment = (nextPiped: boolean): void => {
    endWord();
    redirect = false;
    if (words.length > 0) segments.push({ words, piped });
    words = [];
    piped = nextPiped;
  };
  const add = (text: string): void => {
    word = (word ?? "") + text;
  };
  const text = command.trim();
  /** Delimiters of here-documents opened on the current line: their bodies are data, not commands. */
  const heredocs: string[] = [];
  const skipBodies = (from: number): number => {
    let at = from;
    for (const end of heredocs.splice(0)) {
      while (at < text.length) {
        const stop = text.indexOf("\n", at + 1);
        const line = text.slice(at + 1, stop < 0 ? text.length : stop);
        at = stop < 0 ? text.length : stop;
        if (line.trim() === end) break;
      }
    }
    return at;
  };
  const operator = (nextPiped: boolean): void => {
    simple = false;
    endSegment(nextPiped);
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const next = text[i + 1];
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      add(text.slice(i + 1, end < 0 ? text.length : end));
      i = end < 0 ? text.length : end;
    } else if (c === '"') {
      let j = i + 1;
      let inner = "";
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === "\\" && '"\\$`\n'.includes(text[j + 1] ?? " ")) j++;
        else if (text[j] === "`" || (text[j] === "$" && text[j + 1] === "(")) {
          // A substitution runs commands of its own.
          const tick = text[j] === "`";
          const from = j + (tick ? 1 : 2);
          let to = from;
          for (let depth = 1; to < text.length; to++) {
            if (tick ? text[to] === "`" : text[to] === ")" && --depth === 0) break;
            if (!tick && text[to] === "(") depth++;
          }
          segments.push(...parseShell(text.slice(from, to)).segments);
          simple = false;
          j = to;
          continue;
        }
        inner += text[j] ?? "";
      }
      add(inner);
      i = j;
    } else if (c === "\\") {
      if (next !== "\n") add(next ?? "");
      i++;
    } else if (c === "#" && word === undefined) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end - 1;
    } else if (c === " " || c === "\t") endWord();
    else if (c === "<" && next === "<" && text[i + 2] !== "<" && text[i - 1] !== "<") {
      endWord();
      const found = /^<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(text.slice(i));
      if (found) {
        heredocs.push(found[2] as string);
        i += found[0].length - 1;
      } else i++;
    } else if (c === ">" || c === "<" || (c === "&" && next === ">")) {
      if (word !== undefined && /^\d+$/.test(word)) word = undefined;
      endWord();
      while (">&<|".includes(text[i + 1] ?? " ")) i++;
      redirect = true;
    } else if (c === "|") {
      if (next === "|") i++;
      else if (next === "&") i++;
      operator(next !== "|");
    } else if (c === "&" || c === ";" || c === "\n") {
      if (next === c) i++;
      // A new line after here-documents starts with their bodies.
      if (c === "\n" && heredocs.length > 0) i = skipBodies(i);
      if (i < text.length - 1) operator(false);
      else endSegment(false);
    } else if (c === "$" && next === "(") {
      i++;
      operator(false);
    } else if (c === "(" || c === ")" || c === "`") operator(false);
    else add(c);
  }
  endSegment(false);
  return { segments, simple };
}

/** The search program a command runs and its arguments, past assignments and wrappers such as `timeout`. */
function searchCommand(words: string[]): { program: string; args: string[]; viaXargs: boolean } | undefined {
  let i = 0;
  let viaXargs = false;
  for (; i < words.length; i++) {
    const w = words[i] as string;
    const name = w.slice(w.lastIndexOf("/") + 1);
    if (SEARCH_PROGRAMS.has(name)) return { program: name, args: words.slice(i + 1), viaXargs };
    if (name === "xargs") viaXargs = true;
    const skippable =
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) ||
      ["command", "time", "nice", "timeout", "env", "xargs", "do", "then", "if", "while", "!"].includes(
        name,
      ) ||
      /^\d+[smh]?$/.test(w) ||
      (viaXargs && w.startsWith("-"));
    if (!skippable) return undefined;
  }
  return undefined;
}

/** Options that take the next word as their value. */
const VALUED: Record<"grep" | "rg", { short: string; long: Set<string> }> = {
  grep: {
    short: "efmABCdD",
    long: new Set(["regexp", "file", "max-count", "after-context", "before-context", "context", "label"]),
  },
  rg: {
    short: "efmABCgtTdjMrE",
    long: new Set([
      "regexp",
      "file",
      "max-count",
      "after-context",
      "before-context",
      "context",
      "glob",
      "iglob",
      "type",
      "type-not",
      "type-add",
      "max-depth",
      "threads",
      "max-columns",
      "replace",
      "encoding",
      "sort",
      "sortr",
      "color",
      "max-filesize",
      "engine",
      "pre",
      "pre-glob",
    ]),
  },
};

/** The one pattern of a grep or rg argument list; null when there is none, several, or it comes from a file. */
export function patternOf(program: string, args: string[]): string | null {
  const table = VALUED[program === "rg" ? "rg" : "grep"];
  const explicit: string[] = [];
  let positional: string | undefined;
  let fromFile = false;
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (!literal && a === "--") literal = true;
    else if (!literal && a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = a.slice(2, eq < 0 ? a.length : eq);
      if (program === "rg" && (name === "files" || name === "type-list")) return null;
      if (!table.long.has(name)) continue;
      const value = eq < 0 ? args[++i] : a.slice(eq + 1);
      if (name === "regexp") explicit.push(value ?? "");
      if (name === "file") fromFile = true;
    } else if (!literal && a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const f = a[j] as string;
        if (!table.short.includes(f)) continue;
        const value = j + 1 < a.length ? a.slice(j + 1) : args[++i];
        if (f === "e") explicit.push(value ?? "");
        if (f === "f") fromFile = true;
        break;
      }
    } else positional ??= a;
  }
  if (fromFile || explicit.length > 1) return null;
  return explicit[0] ?? positional ?? null;
}

export type Call =
  | { type: "search"; tool: "grep" | "glob" | "bash"; pattern: string | null }
  /** Runs grep or rg, but not as one simple command: `filter` when every one of them only reads a pipe. */
  | { type: "compound"; filter: boolean };

/** What a tool call is, or undefined when it is no search. */
export function classify(tool: string, input: unknown): Call | undefined {
  const field = (name: string): string | undefined => {
    const v = (input as Record<string, unknown> | null | undefined)?.[name];
    return typeof v === "string" ? v : undefined;
  };
  if (tool === "Grep" || tool === "Glob") {
    return { type: "search", tool: tool === "Grep" ? "grep" : "glob", pattern: field("pattern") ?? null };
  }
  if (tool !== "Bash") return undefined;
  const command = field("command");
  if (command === undefined) return undefined;
  const shell = parseShell(command);
  const searches = shell.segments.flatMap((s) => {
    const found = searchCommand(s.words);
    return found ? [{ ...found, piped: s.piped }] : [];
  });
  const first = searches[0];
  if (!first) return undefined;
  if (shell.simple && !first.viaXargs) {
    return { type: "search", tool: "bash", pattern: patternOf(first.program, first.args) };
  }
  return { type: "compound", filter: searches.every((s) => s.piped && !s.viaXargs) };
}
