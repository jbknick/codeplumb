import { pad } from "./text.js";

function Label({ value }) {
  return <b>{pad(value)}</b>;
}

export function Greeting({ name }) {
  return <Label value={name} />;
}
