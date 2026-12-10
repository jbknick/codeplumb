import { formatTotal } from "../format.js";

export function Badge({ values }) {
  return <span className="badge">{formatTotal(values)}</span>;
}
