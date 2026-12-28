/** Keeps a rules audit answer under the response limit, so the envelope never cuts it blindly. */

/** An answer is cut before the serialized text passes this (the envelope cap is 4,000). */
export const PAGE_BUDGET = 3500;

/**
 * Pops items off the longest of `lists` (by serialized size) until `answer()` serializes within `budget` or every list
 * is down to one item. `answer` reads the lists live, so it can report how many are left out.
 */
export function shrink(answer: () => unknown, lists: unknown[][], budget = PAGE_BUDGET): void {
  while (JSON.stringify(answer()).length > budget) {
    let longest: unknown[] | undefined;
    let size = 0;
    for (const list of lists) {
      const n = list.length > 1 ? JSON.stringify(list).length : 0;
      if (n > size) {
        longest = list;
        size = n;
      }
    }
    if (longest === undefined) return;
    longest.pop();
  }
}
