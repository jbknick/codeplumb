import { randomBytes, timingSafeEqual } from "node:crypto";

/** Claim tokens live in this server process only: a work id is guessable, a token is not. */
const tokens = new Map<string, { token: string; worker: string }>();
const key = (dataDir: string, workId: string) => `${dataDir}\0${workId}`;

/** Issues a fresh token for a claim (a reissue replaces the old one). */
export function issueClaimToken(dataDir: string, workId: string, worker: string): string {
  const token = randomBytes(24).toString("base64url");
  tokens.set(key(dataDir, workId), { token, worker });
  return token;
}

/** The worker that holds the claim when the token matches, otherwise undefined (missing and wrong look alike). */
export function workerForToken(
  dataDir: string,
  workId: string,
  token: string | undefined,
): string | undefined {
  const held = tokens.get(key(dataDir, workId));
  if (!held || typeof token !== "string") return undefined;
  const a = Buffer.from(held.token);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b) ? held.worker : undefined;
}

/** Forgets every token (tests). */
export function resetClaimTokens(): void {
  tokens.clear();
}
