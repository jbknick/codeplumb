export function add(a, b) {
  return a + b;
}

export function sum(values) {
  let total = 0;
  for (const v of values) total = add(total, v);
  return total;
}
