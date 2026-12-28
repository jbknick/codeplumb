import { addTax } from "./tax";

export function gross(): number {
  return addTax(1);
}
