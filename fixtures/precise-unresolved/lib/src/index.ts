export function formatPrice(cents: number): string {
  return String(cents);
}

export function roundPrice(cents: number): number {
  return Math.round(cents);
}
