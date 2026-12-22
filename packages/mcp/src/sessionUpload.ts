import { createHash, randomBytes } from "node:crypto";
import {
  buildChangeSet,
  type CodePlumbConfig,
  CodePlumbError,
  type CodePlumbPaths,
  changeSetRecords,
  currentBranch,
  defaultBranch,
  loadConfig,
  readCredential,
  resolveTeamSettings,
  type Store,
  type TeamClient,
  teamClient,
  untrustedText,
} from "@codeplumb/core";
import {
  assertNoSource,
  type PartRecord,
  splitIntoParts,
  supports,
  type UploadStart,
} from "@codeplumb/protocol";
import type { Logger } from "./log.js";

// What an agent session has changed so far, as a change set (spec section 11, "Session change sets"). It is the one
// upload of work that is not pushed, so it is off unless `team.upload.working` is true in this machine's config file,
// and it sends what a branch change set sends: ids (which hold names and paths), hops, a branch name, a commit and
// times. No file text, no signature, no description. Nothing here runs in a hook; a hook starts no timer and makes no
// request. Every request is a background one: a tool call never waits for it and never sees its failure.

/** At most one upload this often. */
export const UPLOAD_INTERVAL_MS = 60_000;
/** The most `close()` waits for the server. */
export const CLOSE_LIMIT_MS = 2000;
/** A failure is written to the log at most this often; the rest are dropped. */
export const LOG_INTERVAL_MS = 10 * 60_000;
/** How often, and how long apart, the server is asked whether it has loaded the upload. */
const STATUS_READS = 5;
const STATUS_WAIT_MS = 500;
/** One part is at most about a megabyte; a slow link gets longer than the client's default 5 s. */
const REQUEST_TIMEOUT_MS = 15_000;

/** Stops a scheduled call. */
export type CancelTimer = () => void;
export type SetTimer = (fn: () => unknown, ms: number) => CancelTimer;

const realTimer: SetTimer = (fn, ms) => {
  const timer = setTimeout(() => void fn(), ms);
  timer.unref(); // a waiting upload never keeps the process alive
  return () => clearTimeout(timer);
};

export interface SessionUploaderOptions {
  paths: CodePlumbPaths;
  log: Logger;
  /** Default `process.env`. Settings, the credentials file and the data dir come from it. */
  env?: NodeJS.ProcessEnv;
  /** Opens the store the change set's impact is read from; the uploader closes it after each build. */
  openStore: () => Store;
  /** For tests: the fetch of the team client. */
  fetch?: typeof fetch;
  /** For tests: the clock, in milliseconds. Default `Date.now`. */
  now?: () => number;
  /** For tests: schedules `fn` after `ms` and returns the call that cancels it. Default `setTimeout`, unreferenced. */
  setTimer?: SetTimer;
  /** For tests: the 16 random bytes the session id is made from. Default `crypto.randomBytes(16)`. */
  randomBytes?: () => Uint8Array;
}

export interface SessionUploader {
  /** The first 12 hex characters of the SHA-256 of 16 random bytes drawn when this uploader was made. */
  readonly sessionId: string;
  /**
   * The working layer may have changed. When the key is on and a user is signed in, schedules an upload (none is
   * scheduled while one is already waiting or running); otherwise does nothing at all, not even a timer.
   */
  notifyChanged(): void;
  /** Uploads now what changed since the last upload, whatever the spacing, and resolves when done. Never rejects. */
  flush(): Promise<void>;
  /** Stops the timer and closes the session's change set; resolves within 2 s whatever the server does. Never rejects. */
  close(): Promise<void>;
}

interface Target {
  config: CodePlumbConfig;
  server: string;
  org: string;
  token: string;
  /** The signed-in user's GitHub login. */
  user: string;
}

export function createSessionUploader(o: SessionUploaderOptions): SessionUploader {
  const env = o.env ?? process.env;
  const now = o.now ?? Date.now;
  const setTimer = o.setTimer ?? realTimer;
  const draw = o.randomBytes ?? ((): Uint8Array => randomBytes(16));
  const sessionId = createHash("sha256").update(draw()).digest("hex").slice(0, 12);
  const startedAt = new Date(now()).toISOString();

  let closed = false;
  let dirty = false;
  let cancelTimer: CancelTimer | undefined;
  let running: Promise<void> | undefined;
  let lastRunAt: number | undefined;
  let lastHash: string | undefined;
  /** Set once the server has accepted the begin request: from then on a close has something to close. */
  let uploaded: { repo: string; id: string } | undefined;
  let lastLogAt: number | undefined;
  let unsupportedLogged = false;
  /** Set by a 402: the server does not take this upload, so this process makes no further one. */
  let refused = false;
  let closing: Promise<void> | undefined;

  /** Where to upload and as whom, or undefined when the key is off, no team is linked or nobody is signed in. */
  function target(requireKey: boolean): Target | undefined {
    try {
      const config = loadConfig(o.paths);
      const settings = resolveTeamSettings(config, env);
      if (requireKey && !settings.upload.working) return undefined;
      if (settings.server === undefined || settings.org === undefined) return undefined;
      const credential = readCredential(settings.server, env);
      if (credential === undefined || credential.user === "") return undefined;
      const expires = Date.parse(credential.expires_at);
      if (!Number.isNaN(expires) && expires <= now()) return undefined;
      return {
        config,
        server: settings.server,
        org: settings.org,
        token: credential.token,
        user: credential.user,
      };
    } catch {
      return undefined; // an unreadable config or credentials file is the same as no sign-in
    }
  }

  const clientFor = (t: Target, timeoutMs: number): TeamClient =>
    teamClient(o.paths, t.config, {
      env,
      server: t.server,
      org: t.org,
      token: t.token,
      timeoutMs,
      ...(o.fetch === undefined ? {} : { fetch: o.fetch }),
    });

  function logFailure(what: string, err: unknown): void {
    const at = now();
    if (lastLogAt !== undefined && at - lastLogAt < LOG_INTERVAL_MS) return;
    lastLogAt = at;
    o.log.error(what, err);
  }

  /** The hash of what would be sent, without `updated_at`, so a change set that did not change is not sent again. */
  const payloadHash = (records: readonly PartRecord[]): string =>
    createHash("sha256")
      .update(JSON.stringify(records.map((r) => (r.t === "c" ? { ...r, updated_at: undefined } : r))))
      .digest("hex");

  const pause = (ms: number): Promise<void> => new Promise((resolve) => void setTimer(resolve, ms));

  async function upload(): Promise<void> {
    if (refused) return;
    const t = target(true);
    if (t === undefined) return;
    const client = clientFor(t, REQUEST_TIMEOUT_MS);
    await client.ready();
    if (!supports(client.serverProtocol(), "session_change_sets")) {
      if (!unsupportedLogged) {
        unsupportedLogged = true;
        o.log.info("the team server does not take session change sets yet; working changes are not uploaded");
      }
      return;
    }
    const store = o.openStore();
    let changeSet: Awaited<ReturnType<typeof buildChangeSet>>["changeSet"];
    try {
      ({ changeSet } = await buildChangeSet(store, o.paths, {
        source: "session",
        sessionId,
        base_branch: defaultBranch(o.paths.root),
        owner: t.user,
        head_ref: currentBranch(o.paths.root) ?? "", // "" on a detached HEAD
        created_at: startedAt,
        now: new Date(now()).toISOString(),
      }));
    } finally {
      store.close();
    }
    // A session that has changed nothing yet is not announced; one that changed something and then undid it is
    // updated, so the team stops seeing code that is gone.
    if (changeSet.nodes.length === 0 && uploaded === undefined) return;
    const records = changeSetRecords(changeSet);
    const hash = payloadHash(records);
    if (hash === lastHash) return;

    const start: UploadStart = {
      kind: "change_set",
      counts: {
        nodes: records.filter((r) => r.t === "n").length,
        radius: records.filter((r) => r.t === "r").length,
      },
      source: "session",
      owner: t.user,
    };
    assertNoSource(start);
    for (const record of records) assertNoSource(record);
    const begun = await client.beginUpload(o.paths.repo, start, changeSet.id);
    uploaded = { repo: o.paths.repo, id: changeSet.id };
    const parts = splitIntoParts(records, begun);
    if (parts.length === 0 || parts.length > begun.max_parts) {
      throw new Error(
        `the change set needs ${parts.length} parts; the server takes at most ${begun.max_parts}`,
      );
    }
    for (const [i, part] of parts.entries()) await client.putPart(begun.upload_id, i + 1, part, parts.length);
    // The payload counts as sent only once the server has loaded it: a finalize that fails later is retried by the
    // next upload. A server still loading is asked a few more times; after that the next upload sends it again.
    for (let read = 0; read < STATUS_READS; read += 1) {
      if (read > 0) await pause(STATUS_WAIT_MS);
      const status = await client.uploadStatus(begun.upload_id);
      if (status.status === "failed")
        throw new Error(`the server refused the change set: ${status.error ?? ""}`);
      if (status.status === "done") {
        lastHash = hash;
        return;
      }
      if (status.status === "superseded") {
        logFailure(
          "session upload superseded",
          new Error("the server superseded this upload with a newer one"),
        );
        return;
      }
    }
  }

  function startRun(): Promise<void> {
    if (running !== undefined) return running;
    dirty = false;
    lastRunAt = now();
    running = (async () => {
      try {
        await upload();
      } catch (err) {
        if (err instanceof CodePlumbError && err.answer?.status === 402) {
          refused = true;
          o.log.info(
            `the team server refused the session upload, so no more are sent: ${untrustedText(err.message, 500)}`,
          );
        } else logFailure("session upload failed", err);
      } finally {
        running = undefined;
        if (dirty && !closed && !refused) schedule();
      }
    })();
    return running;
  }

  function schedule(): void {
    const wait = lastRunAt === undefined ? 0 : Math.max(0, lastRunAt + UPLOAD_INTERVAL_MS - now());
    cancelTimer = setTimer(() => {
      cancelTimer = undefined;
      return startRun();
    }, wait);
  }

  async function closeSession(): Promise<void> {
    cancelTimer?.();
    cancelTimer = undefined;
    const work = (async () => {
      if (running !== undefined) await running;
      if (uploaded === undefined) return;
      // The key may have been turned off meanwhile; what was uploaded is still closed.
      const t = target(false);
      if (t === undefined) return;
      await clientFor(t, CLOSE_LIMIT_MS).closeChangeSet(uploaded.repo, uploaded.id, { merged: false });
    })().catch((err: unknown) => logFailure("closing the session change set failed", err));
    let cancelLimit: CancelTimer | undefined;
    const limit = new Promise<void>((resolve) => {
      cancelLimit = setTimer(resolve, CLOSE_LIMIT_MS);
    });
    await Promise.race([work, limit]);
    cancelLimit?.();
  }

  return {
    sessionId,
    notifyChanged() {
      if (closed || refused) return;
      if (target(true) === undefined) return;
      dirty = true;
      if (cancelTimer !== undefined || running !== undefined) return;
      schedule();
    },
    async flush() {
      if (closed) return;
      if (running !== undefined) await running;
      cancelTimer?.();
      cancelTimer = undefined;
      if (dirty) await startRun();
    },
    close() {
      closed = true;
      closing ??= closeSession();
      return closing;
    },
  };
}
