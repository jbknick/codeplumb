/** An interface with a property whose name is not an identifier. */
export interface Labels {
  "aria-label": string;
  size: number;
}

export function label(text: string): Labels {
  return { "aria-label": text, size: text.length };
}
