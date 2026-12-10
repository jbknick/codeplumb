import { Greeting } from "./greeting.js";
import { shout } from "./legacy.js";

export function run(name: string): string {
  return shout(String(Greeting({ name })));
}
