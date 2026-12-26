/** The codes `CodePlumbError` carries. The `team_*` codes come from talking to a team server (spec section 20); `no_default_branch` from `defaultBranch`. */
export type CodePlumbErrorCode =
  | "team_config"
  | "team_unauthorized"
  | "team_forbidden"
  | "team_unreachable"
  | "team_protocol"
  | "team_rejected"
  | "origin_too_large"
  | "no_default_branch";

/** An error with a stable `code`, so a command can print one line that names it and choose its advice. */
export class CodePlumbError extends Error {
  constructor(
    readonly code: CodePlumbErrorCode,
    message: string,
    /** For an error the server answered: the HTTP status and the protocol `error` code (`conflict`, `budget`, ...). */
    readonly answer?: { status: number; error?: string },
  ) {
    super(message);
    this.name = "CodePlumbError";
  }
}
