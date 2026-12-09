/** What a hook has to say; the wrapper turns it into stdout and an exit code for the host. */
export type HookResult =
  | { kind: "pass" }
  | { kind: "context"; text: string }
  | { kind: "reprompt"; text: string };

export const PASS: HookResult = { kind: "pass" };
