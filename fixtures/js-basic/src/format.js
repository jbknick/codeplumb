import { sum } from "./math.js";

export function formatTotal(values) {
  const total = sum(values);
  return `Total: ${total.toFixed(2)}`;
}

// eslint-disable-next-line no-unused-vars
export const unusedLabel = "total";
