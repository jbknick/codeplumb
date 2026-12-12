/** What a hook has to say; the wrapper turns it into stdout and an exit code for the host. */
export type HookResult =
  | { kind: "pass" }
  | { kind: "context"; text: string }
  | {
      kind: "reprompt";
      text: string;
      /** How many of the findings are marked Required in CI: the wrapper says so once the re-prompt cap is hit. */
      required?: number;
    };

export const PASS: HookResult = { kind: "pass" };
