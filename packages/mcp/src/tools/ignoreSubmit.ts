import {
  IGNORE_KINDS,
  IGNORE_MAX_ENTRIES,
  IGNORE_MAX_GLOB,
  IGNORE_MAX_REASON,
  loadConfig,
  scanTree,
  submitIgnores,
  writeSeenDirs,
} from "@codeplumb/core";
import { z } from "zod";
import { defineTool } from "../tool.js";

export const ignoreSubmitTool = defineTool({
  name: "codeplumb_ignore_submit",
  description:
    "Submits the ignores you chose after codeplumb_ignore_status, as {entries: [{glob, kind, reason}]}. kind is one of build, deps, vendored, generated, fixture-data; glob is repo-relative (for example public/vendor/** or core/out/**); a glob with no slash matches that name at any depth (moment.js also matches src/moment.js), so write ./moment.js to match only the root file; reason is one short sentence for the reviewer. An empty list is valid: it records that you looked. " +
    "CodePlumb validates every entry (no manifests or rule files, no .., no negation, nothing a built-in exclude already covers) and writes the valid ones to .codeplumb/ignore.json with source agent. The answer is {ok, accepted, rejected: [{glob, reason}], dropped, total}. " +
    "When ok is false and dropped and total are present, the set would drop over 60% of the indexable files and nothing was written: show the user the counts and what you proposed, and propose less. " +
    "After ok, tell the user which globs were ignored and why, and that .codeplumb/ignore.json is theirs to review and commit; never commit it yourself.",
  inputSchema: {
    entries: z
      .array(
        z.object({
          glob: z.string().min(1).max(IGNORE_MAX_GLOB),
          kind: z.enum(IGNORE_KINDS),
          reason: z.string().max(IGNORE_MAX_REASON),
        }),
      )
      .max(IGNORE_MAX_ENTRIES)
      .describe("The ignores to add"),
  },
  run({ entries }, { paths }) {
    const config = loadConfig(paths);
    const r = submitIgnores(paths.root, config, entries);
    // The directories seen now are what `sync` compares against; a refused set records nothing, so the agent is asked again.
    if (r.ok) writeSeenDirs(paths.dataDir, scanTree(paths.root, loadConfig(paths)).dirSet);
    return r;
  },
});
