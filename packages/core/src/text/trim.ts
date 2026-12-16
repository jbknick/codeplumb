/**
 * Trimming by loop instead of by regex. A pattern such as `/\/+$/` is tried at every start position, and each try
 * scans the whole run of slashes, so a long run that ends in another character takes quadratic time. These helpers
 * make one pass.
 */

/** Removes every trailing character that is in `chars` (a string of single characters). */
export function trimEndChars(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s.charAt(end - 1))) end--;
  return end === s.length ? s : s.slice(0, end);
}

/** Removes every leading character that is in `chars` (a string of single characters). */
export function trimStartChars(s: string, chars: string): string {
  let start = 0;
  while (start < s.length && chars.includes(s.charAt(start))) start++;
  return start === 0 ? s : s.slice(start);
}

/** The text before the first `?` or `#`, which is the whole text when it has neither. */
export function dropQueryAndHash(s: string): string {
  const at = s.search(/[?#]/);
  return at < 0 ? s : s.slice(0, at);
}
