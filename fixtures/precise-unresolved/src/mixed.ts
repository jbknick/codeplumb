import { formatPrice } from "@demo/lib";
import { roundPrice } from "../lib/src/index.js";

export function receipt(): string {
  return formatPrice(roundPrice(1));
}
