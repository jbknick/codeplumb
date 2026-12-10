import { formatTotal } from "./format.js";
import { add } from "./math.js";
import { Badge } from "./components/Badge.jsx";
import { Panel } from "./components/panel.js";

export function main(values) {
  console.log(formatTotal(values), add(1, 2));
  return [Badge, Panel];
}
