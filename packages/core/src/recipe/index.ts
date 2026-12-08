export * from "./check.js";
export { applyDataAccess, type DataAccessArgs, hasDataAccess, listTextFiles } from "./data-access.js";
export * from "./detect.js";
export * from "./draft.js";
export {
  applyRecipe,
  type ExampleResult,
  type FileFacts,
  findRule,
  matchFile,
  rulesFor,
  runExamples,
} from "./engine.js";
export * from "./gate.js";
export * from "./load.js";
export * from "./lock.js";
export * from "./nodes.js";
export * from "./promote.js";
export { isQueryFile } from "./query-files.js";
export * from "./schema.js";
<<<<<<< HEAD
export * from "./work.js";
=======
export * from "./templates.js";
>>>>>>> c5983360 (R08: Rule templates: init proposes gated rules for known dependencies (#81))
