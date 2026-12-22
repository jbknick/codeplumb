import { untrustedText } from "./untrusted.js";

// Whether the server has refused descriptions with a 402 in this process. The lookup and the upload share it, so after
// one refusal neither asks again. It is held in memory only: the next process asks anew.

let refused = false;

export function descriptionsRefused(): boolean {
  return refused;
}

/** For a failed description request: on a 402, remembers it and returns the line to log; otherwise `undefined`. */
export function noteDescriptionRefusal(err: unknown): string | undefined {
  const answer = (err as { answer?: { status?: number } }).answer;
  if (answer?.status !== 402) return undefined;
  refused = true;
  return `the team server refused the description request: ${untrustedText((err as Error).message, 500)}`;
}

/** For tests: forgets the refusal, as a new process would. */
export function resetDescriptionRefusal(): void {
  refused = false;
}
