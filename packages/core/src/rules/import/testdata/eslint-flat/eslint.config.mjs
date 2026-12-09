import boundaries from "eslint-plugin-boundaries";
import { buildElements } from "./tools/elements.js";

// Flat config built with code: it must not run, and the import must warn.
export default [
  {
    plugins: { boundaries },
    settings: { "boundaries/elements": buildElements() },
    rules: { "boundaries/element-types": [2, { default: "disallow" }] },
  },
];
