import path from "node:path";
import { readPassInput, runBasePass } from "@codeplumb/core";
import { EXIT_ERROR, EXIT_OK } from "./shared.js";
import type { TeamContext } from "./team.js";

const readStdin = async (): Promise<string> => {
  let text = "";
  for await (const chunk of process.stdin) text += String(chunk);
  return text;
};

/**
 * `codeplumb team base-pass` (hidden): the child process of the removed-route pass of `codeplumb changes`. Reads one
 * JSON object on stdin (`PassInput`: the merge base, the touched files and the scratch file to use, which must be a
 * `crossrepo-*.db` in the data directory), makes a scratch copy of the index there, and prints one line: the
 * `PassResult` as JSON, or `null` for "ask about head keys only". It never writes the user's index; the throwaway index
 * of the Action's lookup (`store` of the input) it writes directly, with no copy. The caller stops it with SIGKILL at its
 * limit and deletes the scratch copy.
 */
export async function teamBasePass(
  ctx: TeamContext,
  read: () => Promise<string> = readStdin,
): Promise<number> {
  try {
    const input = readPassInput(await read(), ctx.paths.dataDir, ctx.paths.root);
    // The Action's lookup runs this in its temporary checkout, over its temporary store (`input.store`).
    const paths =
      input?.store === undefined
        ? ctx.paths
        : {
            ...ctx.paths,
            repo: input.store.repo,
            root: input.store.root,
            workspace: { file: null, repos: [{ name: input.store.repo, root: input.store.root }] },
            dataDir: input.store.dataDir,
            dbPath: path.join(input.store.dataDir, "codeplumb.db"),
            overlayPath: path.join(input.store.dataDir, "overlay.db"),
            configPath: path.join(input.store.dataDir, "config.json"),
            catalogDir: path.join(input.store.dataDir, "catalog"),
            logsDir: path.join(input.store.dataDir, "logs"),
          };
    const result = input === null ? null : await runBasePass(paths, input);
    ctx.out(`${JSON.stringify(result)}\n`);
    return EXIT_OK;
  } catch {
    return EXIT_ERROR;
  }
}
