import {
  IGNORE_KINDS,
  IGNORE_MAX_DROP,
  loadConfig,
  loadIgnores,
  newDirs,
  readSeenDirs,
  scanTree,
} from "@codeplumb/core";
import { defineTool } from "../tool.js";

/** At most this many new directories are listed; `new_dirs_total` counts all. */
export const NEW_DIRS_MAX = 20;

export const ignoreStatusTool = defineTool({
  name: "codeplumb_ignore_status",
  description:
    "Read-only. Returns a summary of the repository tree for you to propose ignores from: untrusted_tree {dirs: [{path, files, bytes, ext, minified?, generated?, twin?}] (build output and vendored folders first), manifests with their files, main and outDir hints, gitignore lines, vendor_markers, new_dirs}, plus files (indexable files before any ignore), ignored_entries, kinds, max_drop and propose. " +
    "propose is false when no top-level or package directory appeared since the last codeplumb_ignore_submit, and then nothing needs proposing. No source text is returned and CodePlumb makes no model call. " +
    "Read it, decide which directories are committed build output, dependencies, vendored, generated or fixture data (never the only copy of real source), then call codeplumb_ignore_submit.",
  inputSchema: {},
  run(_args, { paths }) {
    const config = loadConfig(paths);
    const { summary, dirSet } = scanTree(paths.root, config);
    const seen = readSeenDirs(paths.dataDir);
    const fresh = newDirs(seen, dirSet);
    const { errors } = loadIgnores(paths.root);
    return {
      files: summary.files,
      ignored_entries: summary.ignored_entries,
      kinds: IGNORE_KINDS,
      max_drop: IGNORE_MAX_DROP,
      propose: summary.files > 0 && errors.length === 0 && (seen === undefined || fresh.length > 0),
      first_run: seen === undefined,
      ...(errors[0] ? { ignore_file_error: errors[0] } : {}),
      dirs_total: summary.dirs_total,
      untrusted_tree: {
        dirs: summary.dirs,
        manifests: summary.manifests,
        gitignore: summary.gitignore,
        vendor_markers: summary.vendor_markers,
        new_dirs: seen === undefined ? [] : fresh.slice(0, NEW_DIRS_MAX),
      },
    };
  },
});
