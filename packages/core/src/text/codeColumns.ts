/** A `'` that is an apostrophe: after a letter, digit, `_` or `$` (`Don't`), or after `}`, `)` or `]` and before a letter (`{name}'s`). */
function isApostrophe(line: string, i: number): boolean {
  const before = line[i - 1] ?? "";
  if (/[\w$]/.test(before)) return true;
  return /[})\]]/.test(before) && /[A-Za-z]/.test(line[i + 1] ?? "");
}

/**
 * For each column of one line, whether it is code (not inside a comment or a string literal). One linear scan that
 * knows `'` and `"` strings with backslash escapes, `//` to the end of the line, and `/* ... *\/` on the line (a
 * block comment that starts and does not end on the line is comment to its end); a line that starts with `//` or `*`
 * is all comment. When the scan is unsure the text is code: a backtick opens no string: between two backticks on the line
 * nothing is read as a comment or a string (`${}` is not parsed), an unclosed backtick leaves the rest of the line as code, and the line that closes a template is code, a quote with no closing quote on the line opens nothing, and a `'` right
 * after a letter, digit, `_` or `$` (`Don't`), or after `}`, `)` or `]` and before a letter (`{name}'s`), is an apostrophe, not a string. Not understood, so read as code or as
 * string by the same rules: regex literals (`/"/` is a lone quote and so code; `/'.*'/` reads as a string), and a
 * block-comment middle line that does not start with `*` (code). A caller that reads a file line by line passes one
 * `carry` for all of them, which keeps "inside a template literal" from one line to the next; a backtick in a regex
 * literal or an unmarked comment line then leaves the following lines read as code until the next backtick. A backslash outside a string or comment skips the next
 * character, so `/\//g` has no comment and `/\'/` opens no string; a quote inside a regex class (`/["]/`) still opens one.
 */
export function codeColumns(line: string, carry?: { template: boolean }): boolean[] {
  const code: boolean[] = new Array(line.length).fill(true);
  const lead = line.trimStart();
  // Inside a template literal such a line is template text, not a comment.
  if (carry?.template !== true && (lead.startsWith("//") || lead.startsWith("*"))) return code.fill(false);
  const noClose = new Set<string>(); // a quote character with no closing one after some point: the later ones have none either
  let block = false;
  let template = carry?.template === true; // between two backticks: nothing is read as a comment or a string
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (template) {
      if (c === "\\") i++;
      else if (c === "`") template = false;
    } else if (block) {
      code[i] = false;
      if (c === "*" && line[i + 1] === "/") {
        code[++i] = false;
        block = false;
      }
    } else if (c === "\\") {
      i++; // outside strings and comments a backslash is a regex escape (`/\//g`, `/\'/`): the next character is nothing special
    } else if (c === "`") {
      template = true;
    } else if ((c === "'" || c === '"') && !noClose.has(c) && !(c === "'" && isApostrophe(line, i))) {
      let j = i + 1;
      while (j < line.length && line[j] !== c) j += line[j] === "\\" ? 2 : 1;
      if (j >= line.length) noClose.add(c);
      else {
        for (let k = i; k <= j; k++) code[k] = false;
        i = j;
      }
    } else if (c === "/" && line[i + 1] === "/") {
      for (let j = i; j < line.length; j++) code[j] = false;
      break;
    } else if (c === "/" && line[i + 1] === "*") {
      block = true;
      code[i] = false;
      code[++i] = false;
    }
  }
  if (carry !== undefined) carry.template = template;
  return code;
}
