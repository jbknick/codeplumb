// Entry point of the Action's script; bundled by tsup into plugin/dist/action.js (and so into the release tarball).
import { finishRun, run } from "./run.js";

try {
  const r = await run(process.env);
  console.log(`codeplumb-action: ${r.comment}`);
  // A failed boundary check (mode `check`) fails the job after the comment is up. It is a returned result: no `::error`.
  process.exitCode = finishRun(r, process.env, (line) => console.log(line));
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  // A review that cannot be produced fails the job; a comment that cannot be posted never does (see run.ts).
  console.log(`::error title=Codeplumb::${msg.replace(/[\r\n]+/g, " ")}`);
  process.exitCode = 1;
}
