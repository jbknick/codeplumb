import { add, sum } from "./math.js";

export function testAdd() {
  return add(1, 2) === 3 && sum([1, 2, 3]) === 6;
}
