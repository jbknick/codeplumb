/** A type with a constructor, a field, a getter and a setter. */
export class Widget {
  private current: number;

  constructor(size: number) {
    this.current = size;
  }

  get size(): number {
    return this.current;
  }

  set size(value: number) {
    this.current = value;
  }
}

/** An enum with a member. */
export enum Color {
  Red,
  Blue,
}

export function identity<T>(v: T): T {
  return v;
}

export function apply(v: number, f: (n: number) => number): number {
  return f(v);
}

export function double(n: number): number {
  return n * 2;
}

/** A type used as a generic argument. */
export async function load(): Promise<Widget> {
  return new Widget(1);
}

/** Constructs a type, reads and writes a property, uses an enum member, passes a callback by name, calls a generic function. */
export function build(): number {
  const w = new Widget(3);
  const size = w.size;
  w.size = size + 1;
  const c = Color.Blue;
  let total = apply(size, double);
  total += c;
  total += identity<number>(total);
  total += double
  (total);
  return total;
}

/** A function nested in a function. */
export function outer(): number {
  const inner = () => double(1);
  return inner();
}
