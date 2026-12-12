// Entry point of the gate step; bundled by tsup into plugin/dist/check.js (and so into the release tarball).
import { gateExitCode, runGate } from "./check.js";

try {
  const result = await runGate(process.env);
  process.exitCode = gateExitCode(result);
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  // Only a misconfigured workflow (no base and head to review) reaches here; every CodePlumb error is a neutral result.
  console.log(`::error title=CodePlumb::${msg.replace(/[\r\n]+/g, " ")}`);
  process.exitCode = 1;
}
