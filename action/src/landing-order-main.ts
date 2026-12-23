// Entry point of the landing order step (`landing-order: block`); bundled by tsup into plugin/dist/landing-order.js
// (and so into the release tarball). It always exits 0: a CodePlumb error never fails the job.
import { runLandingOrder } from "./landingOrder.js";

try {
  await runLandingOrder(process.env);
} catch {
  console.log("::warning title=CodePlumb::landing order not checked: unexpected error");
}
process.exitCode = 0;
