import { z } from "zod";

/**
 * Wire schemas shared by the client and a team server.
 *
 * Evolution rule: request schemas are strict (`z.strictObject`, an unknown key is an error), so nothing travels by
 * accident. Response schemas are tolerant (`z.object`, an unknown key is dropped, never an error), so an older client
 * reads a newer server. A request field that a later protocol version adds is sent only when `supports` says the
 * server knows it (see `FIELD_SINCE` in `routes.ts`).
 */

/**
 * The longest string any field of the protocol allows (ids, paths and change set ids). The upload guard refuses a
 * string longer than this, so a payload that passes the schemas never trips it.
 */
export const MAX_STRING_LENGTH = 1024;

/** Limits the client must respect. The part limits are not here: the server gives them in `UploadBegun`. */
export const LIMITS = {
  workspaces: 500,
  files: 40_000,
  symbols: 250_000,
  edges: 900_000,
  adapter_nodes: 5_000,
  nodes: 5_000,
  radius: 3_000,
  /** Collisions of one change set that an upload carries (the highest by the engine's order). */
  collisions: 50,
  /** Health scopes of one main snapshot (`h` records). */
  health_scopes: 5_000,
  /** Areas (group ids) a change set's health delta names. */
  health_areas: 500,
  /** Endpoint records (`x`) of one main snapshot. */
  endpoint_records: 20_000,
  /** Rule-use records (`l`) of one main snapshot. */
  rule_uses: 200,
  /** Endpoint records (`x`) of one change set. */
  endpoint_records_change_set: 2_000,
  /** Segments of one endpoint path, and characters of one segment. */
  endpoint_segments: 32,
  endpoint_segment_length: 100,
  /** Keys of one cross-repo lookup request. */
  cross_repo_keys: 200,
  /** Matches a client reads from one cross-repo lookup answer; the rest are ignored. */
  cross_repo_matches: 2_000,
  /**
   * The largest legal lookup request body, in bytes, which a server refuses above with 413: 200 keys, each at most
   * 32 segments of 100 characters (3 bytes each in UTF-8, so 303 with quotes and a comma) plus about 70 for the rest of
   * the key, is 200 x (32 x 303 + 70) = 1,953,200, and the `repo` and braces add under 300. 2 MiB.
   */
  cross_repo_request_bytes: 2_097_152,
  /** The largest bug-origin upload body, in bytes of JSON; a server refuses more with 413 `too_large`. */
  bug_origin_request_bytes: 65_536,
  /**
   * The largest lookup answer a client reads, in bytes; it caps the body BEFORE parsing and treats a larger one as no
   * answer. One match is at most about 300 bytes (a repo of 201 characters, a 16-digit `pr`, the role, the method, the
   * key and `base_unread`), so 2,000 matches are about 600,000 and the wrapper a few more. 1 MiB leaves room.
   */
  cross_repo_response_bytes: 1_048_576,
  /** Rows of one drift counts payload. */
  drift_rows: 500,
  links: 50,
  link_length: 300,
  descriptions: 500,
  pull_change_sets: 500,
  groups_per_repo: 100,
  views_per_repo: 100,
  /** Serialized size of one group or saved view, in bytes. */
  item_bytes: 32 * 1024,
  /** `message` of an error and `error` of an upload status, in characters. */
  message: 500,
  /** One whole upload, summed over its parts. */
  upload_gzip_bytes: 30 * 1024 * 1024,
  upload_raw_bytes: 300 * 1024 * 1024,
} as const;

const HEX32 = /^[0-9a-f]{32}$/;
const SHA = /^[0-9a-f]{40}$/;
const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

export const IdSchema = z.string().min(1).max(MAX_STRING_LENGTH);
export const RepoSchema = z
  .string()
  .max(200)
  .regex(/^[^/\s]+\/[^/\s]+$/);
export const ShaSchema = z.string().regex(SHA);
export const HashSchema = z.string().regex(HEX32);
export const IsoSchema = z.iso.datetime();
/** `lang` and `kind` values: a pattern rather than a closed set, so a new language or kind needs no version bump. */
export const LangSchema = z.string().regex(NAME_PATTERN);
export const KindSchema = z.string().regex(NAME_PATTERN);
export const ContentKeySchema = z.string().regex(/^[0-9a-f]{32}:p[0-9]+$/);
const nonNegInt = z.number().int().min(0);
export const GroupIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

// ---- drift counts (the monthly counts of what the checks caught; no path, name or code, see `assertNoSource`)

export const DRIFT_CHECKS = [
  "crossings",
  "cycles",
  "duplicates",
  "suppressions",
  "imports",
  "other",
] as const;
export const LOCAL_EVENTS = ["caught", "fixed", "stale"] as const;
export const CI_EVENTS = ["caught", "blocked", "waived", "existing"] as const;
export const DRIFT_EVENTS = ["caught", "fixed", "stale", "blocked", "waived", "existing"] as const;

export const DriftCountRowSchema = z.strictObject({
  check: z.enum(DRIFT_CHECKS),
  group: GroupIdSchema.nullable(),
  event: z.enum(DRIFT_EVENTS),
  count: z.number().int().min(0).max(1_000_000),
});

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The rows of a counts payload: sorted by check, then group (null first, then bytewise), then event; no repeats. */
function driftRows(events: readonly string[]) {
  return z
    .array(DriftCountRowSchema)
    .max(LIMITS.drift_rows)
    .superRefine((rows, ctx) => {
      rows.forEach((row, i) => {
        if (!events.includes(row.event)) {
          ctx.addIssue({
            code: "custom",
            path: [i, "event"],
            message: `event ${row.event} is not allowed here`,
          });
        }
        const prev = rows[i - 1];
        if (prev === undefined) return;
        const order =
          cmp(prev.check, row.check) ||
          (prev.group === row.group
            ? 0
            : prev.group === null
              ? -1
              : row.group === null
                ? 1
                : cmp(prev.group, row.group)) ||
          cmp(prev.event, row.event);
        if (order === 0)
          ctx.addIssue({ code: "custom", path: [i], message: "repeated check, group and event" });
        else if (order > 0) ctx.addIssue({ code: "custom", path: [i], message: "rows are not sorted" });
      });
    });
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
export const DriftMonthSchema = z.string().regex(MONTH);
export const InstallIdSchema = z.string().regex(/^[0-9a-f]{16}$/);

/** The counts a CI run sends: no install id. */
export const DriftCountsCiSchema = z.strictObject({
  month: DriftMonthSchema,
  source: z.literal("ci"),
  rows: driftRows(CI_EVENTS),
});
/** The counts one machine sends, with the install id. */
export const DriftCountsLocalSchema = z.strictObject({
  month: DriftMonthSchema,
  source: z.literal("local"),
  install: InstallIdSchema,
  rows: driftRows(LOCAL_EVENTS),
});
export const DriftCountsSchema = z.discriminatedUnion("source", [
  DriftCountsLocalSchema,
  DriftCountsCiSchema,
]);

// ---- change set ids (the parsing helpers are in ids.ts)

const PR_ID = /^cs:pr:([^/#\s]+\/[^/#\s]+)#([1-9][0-9]*)$/;
const BRANCH_ID = /^cs:branch:([^/:\s]+\/[^/:\s]+):(.+)$/;
const SESSION_ID = /^cs:session:([^/:\s]+\/[^/:\s]+):([0-9a-f]{12})$/;

/**
 * A change set id: `cs:pr:<repo>#<n>`, `cs:branch:<repo>:<name>` or `cs:session:<repo>:<12 hex>`, at most 1,024
 * characters.
 */
export const ChangeSetIdSchema = z
  .string()
  .max(MAX_STRING_LENGTH)
  .refine((id) => PR_ID.test(id) || BRANCH_ID.test(id) || SESSION_ID.test(id), {
    message: "not a change set id",
  });

// ---- health (computed on the client; an upload carries it as `h` and `d` records, since version 5)

/**
 * The numbers of one scope. Counts are integers; `dup_rate` is a share from 0 to 1. `large_files` and `max_file_lines`
 * (since version 9, `FIELD_SINCE.file_sizes`) are optional: a record with the nine older keys and one with all eleven
 * both parse, and a scope with a file whose line count is unknown carries neither. The two go together: one without the other is refused.
 */
export const HealthMetricsSchema = z
  .strictObject({
    functions: nonNegInt,
    dup_groups: nonNegInt,
    dup_functions: nonNegInt,
    dup_rate: z.number().min(0).max(1),
    cross_out: nonNegInt,
    cross_in: nonNegInt,
    hubs: nonNegInt,
    max_fan_in: nonNegInt,
    avg_direct_consumers: z.number().min(0),
    large_files: nonNegInt.optional(),
    max_file_lines: nonNegInt.optional(),
  })
  .refine((m) => (m.large_files === undefined) === (m.max_file_lines === undefined), {
    message: "large_files and max_file_lines go together",
  });

/** What `committed_at` looks like: UTC to the second, `YYYY-MM-DDTHH:MM:SSZ`, no offset and no fraction. */
export const CommittedAtSchema = z
  .string()
  .regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
  .refine((s) => {
    const t = new Date(s);
    return !Number.isNaN(t.getTime()) && `${t.toISOString().slice(0, 19)}Z` === s;
  }, "committed_at must be a real UTC time");

/** One scope of a health snapshot: the repo, one of its workspaces or one group. */
export const HealthScopeSchema = z.strictObject({
  kind: z.enum(["repo", "workspace", "group"]),
  id: IdSchema,
  metrics: HealthMetricsSchema,
});

/** The health numbers of one commit of `main`. `repo` and `sha` are the upload's own (the `h` records repeat neither). */
export const HealthSnapshotSchema = z.strictObject({
  repo: RepoSchema,
  sha: ShaSchema,
  committed_at: CommittedAtSchema,
  scopes: z.array(HealthScopeSchema).max(LIMITS.health_scopes),
});

/** The health numbers of one pull request's change set, computed at its head. */
export const HealthDeltaSchema = z.strictObject({
  dup_added: nonNegInt,
  dup_removed: nonNegInt,
  crossings_added: nonNegInt,
  radius_direct: nonNegInt,
  radius_potential: nonNegInt,
  radius_reachable: nonNegInt,
  /** Group ids the change touches: distinct, sorted ascending, at most 500. */
  areas: z
    .array(IdSchema)
    .max(LIMITS.health_areas)
    .refine((a) => a.every((x, i) => i === 0 || (a[i - 1] as string) < x), {
      message: "areas must be distinct and sorted",
    }),
});

// ---- endpoint records (what a repository serves and calls; an upload carries them as `x` records, since version 7)

export const ENDPOINT_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "*"] as const;
export const EndpointMethodSchema = z.enum(ENDPOINT_METHODS);
export const EndpointSideSchema = z.enum(["serves", "calls"]);

/** The placeholder for a path parameter: its name is never sent (`/users/:id` is `["users", "{}"]`). */
export const ENDPOINT_PARAM = "{}";

/**
 * One path segment: 1 to 100 characters, either exactly `{}` (a parameter) or a literal. A literal holds no `/` or
 * `\`, no `?` or `#` (so no query string or fragment), no `{` or `}`, no whitespace, no control character (Unicode
 * `Cc`), no surrogate (`Cs`: a lone one is not valid UTF-8 and is 6 bytes in JSON), no format character (`Cf`, which includes the bidirectional overrides) and no line or paragraph separator.
 */
export const EndpointSegmentSchema = z
  .string()
  .min(1)
  .max(LIMITS.endpoint_segment_length)
  .regex(/^(\{\}|[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\s/\\?#{}]+)$/u);

/** 1 to 32 segments, at least one of them literal (a path of parameters alone matches everything). */
export const EndpointSegsSchema = z
  .array(EndpointSegmentSchema)
  .min(1)
  .max(LIMITS.endpoint_segments)
  .refine((segs) => segs.some((s) => s !== ENDPOINT_PARAM), {
    message: "at least one segment must be literal",
  });

/**
 * The fields of an endpoint record, in one place: the `x` record of a main upload and of a change set, and the
 * in-memory forms, all read this shape. The schema checks the form of a field, not what it means: a segment may hold
 * text such as `api.example.com` or `a=b`, and the ids are free text like every id of the protocol. Keeping a host,
 * credentials or a query out of a record is the emitting client's duty (see section 20 of docs/SPEC.md).
 */
const endpointShape = {
  side: EndpointSideSchema,
  method: EndpointMethodSchema,
  segs: EndpointSegsSchema,
  file_id: IdSchema,
  symbol_id: IdSchema.nullable(),
  /**
   * Only `true`, only on a `calls` record: the call's base URL was not read (it came from the environment, or could
   * not be read at all), so a match on its path is a possible caller. Absent means the base was read; `false` is
   * refused, never sent. It holds no host name, URL or variable name.
   */
  base_unread: z.literal(true).optional(),
};
const baseUnreadOnCalls = (r: { side: string; base_unread?: true | undefined }): boolean =>
  r.base_unread === undefined || r.side === "calls";
const BASE_UNREAD_MESSAGE = { message: "base_unread belongs to a calls record only", path: ["base_unread"] };
export const EndpointRecordSchema = z
  .strictObject(endpointShape)
  .refine(baseUnreadOnCalls, BASE_UNREAD_MESSAGE);

// ---- rule-use records (how many uses each forbid rule still has; a main upload carries them as `l` records, since version 8)

/** A forbid rule id as a team wrote it: lowercase letters, digits and dashes, 1 to 64 characters. */
export const RuleUseIdSchema = z.string().regex(/^[a-z0-9-]{1,64}$/);

/**
 * One forbid rule and how many uses of it a checkout still has: `uses` matches in `files` files. Numbers only, never a
 * message, a pattern, a path or text of a file. A rule whose pattern timed out has no record. The id is text a team
 * wrote, so it is uploaded as given.
 */
const ruleUseShape = {
  rule: RuleUseIdSchema,
  uses: z.number().int().min(0),
  files: z.number().int().min(0),
};
export const RuleUseSchema = z.strictObject(ruleUseShape);

// ---- cross-repo lookup (`POST /v1/cross-repo`, since version 7)

/** What to look for: the side of the asking repository's own record, its method and its path. */
export const CrossRepoKeySchema = z.strictObject({
  side: EndpointSideSchema,
  method: EndpointMethodSchema,
  segs: EndpointSegsSchema,
});
export const CrossRepoRequestSchema = z.strictObject({
  repo: RepoSchema,
  keys: z.array(CrossRepoKeySchema).min(1).max(LIMITS.cross_repo_keys),
});

/**
 * The repo of a match, which a client may show to a person: `owner/name` in the characters of a GitHub name (letters,
 * digits, `.`, `_`, `-`), at most 100 each. Stricter than `RepoSchema`, which a request uses for the client's own repo.
 * The owner starts with a letter or digit. The name is neither `.` nor `..` and does not start with `-`; a leading `.` is
 * allowed there because `.github` is a real repository name; a name ending in `.git`, in any case, is refused (GitHub refuses it too).
 */
const MatchRepoSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/(?!-)(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/)
  .refine((repo) => !repo.toLowerCase().endsWith(".git"), {
    message: "a repository name does not end in .git",
  });

/**
 * One match as a client reads it: `key` indexes the request's keys, `role` is the side of the other repository's
 * record, `pr` the number of an open pull request of that repository that changes the record, or null for its `main`.
 */
export const CrossRepoMatchSchema = z.object({
  repo: MatchRepoSchema,
  pr: z.number().int().min(1).nullable(),
  role: EndpointSideSchema,
  method: EndpointMethodSchema,
  key: nonNegInt.max(LIMITS.cross_repo_keys - 1),
  /**
   * `true` when the matched record is a `calls` record whose base URL was not read: the caller is possible, not
   * certain. Anything that is not `true` reads as absent.
   */
  base_unread: z.literal(true).optional().catch(undefined),
});
/**
 * The answer: tolerant. Unknown fields are dropped, and a `matches` that is not an array reads as empty. Each match
 * stays `unknown` so one bad match cannot reject the others; read them with `readCrossRepoMatches`.
 */
export const CrossRepoResponseSchema = z.object({ matches: z.array(z.unknown()).catch([]) });

/**
 * The matches of an answer that can be trusted: at most `LIMITS.cross_repo_matches` are looked at, and a match
 * is kept only when `repo` is `owner/name` shaped, `key` is an integer below `keyCount`, `pr` is null or an integer
 * of at least 1, and `role` and `method` are known values. Anything else is dropped, never passed on. Unknown fields
 * of a kept match are removed.
 */
export function readCrossRepoMatches(
  response: z.infer<typeof CrossRepoResponseSchema>,
  keyCount: number,
): CrossRepoMatch[] {
  const out: CrossRepoMatch[] = [];
  for (const raw of response.matches.slice(0, LIMITS.cross_repo_matches)) {
    const parsed = CrossRepoMatchSchema.safeParse(raw);
    if (parsed.success && parsed.data.key < keyCount) out.push(parsed.data);
  }
  return out;
}

// ---- main snapshot

export const WorkspaceSchema = z.strictObject({
  id: IdSchema,
  name: z.string().min(1).max(512),
  path: z.string().max(MAX_STRING_LENGTH),
});
export const FileSchema = z.strictObject({
  id: IdSchema,
  path: z.string().min(1).max(MAX_STRING_LENGTH),
  workspace: IdSchema,
  lang: LangSchema,
});
export const SymbolSchema = z.strictObject({
  id: IdSchema,
  name: z.string().min(1).max(512),
  kind: KindSchema,
  lang: LangSchema,
  path: z.string().min(1).max(MAX_STRING_LENGTH),
  workspace: IdSchema,
  line_start: z.number().int().min(1),
  line_end: z.number().int().min(1),
  exact_hash: HashSchema,
  renamed_hash: HashSchema.nullable(),
  content_key: ContentKeySchema.nullable(),
});
export const AdapterNodeSchema = z.strictObject({
  id: IdSchema,
  kind: KindSchema,
  workspace: IdSchema,
  /** One line, at most 200 characters. */
  label: z
    .string()
    .max(200)
    .regex(/^[^\r\n]*$/),
  file_id: IdSchema.nullable(),
});
export const EdgeSchema = z.strictObject({ from: IdSchema, to: IdSchema, kind: KindSchema });

export const MainSnapshotSchema = z
  .strictObject({
    repo: RepoSchema,
    sha: ShaSchema,
    workspaces: z.array(WorkspaceSchema).max(LIMITS.workspaces),
    files: z.array(FileSchema).max(LIMITS.files),
    symbols: z.array(SymbolSchema).max(LIMITS.symbols),
    edges: z.array(EdgeSchema).max(LIMITS.edges),
    adapter_nodes: z.array(AdapterNodeSchema).max(LIMITS.adapter_nodes),
    /** The in-memory form of the `h` records and `committed_at`; its `repo` and `sha` are the snapshot's own. */
    health: HealthSnapshotSchema.optional(),
    /** The in-memory form of the `x` records; left out when there are none. */
    endpoints: z.array(EndpointRecordSchema).max(LIMITS.endpoint_records).optional(),
    /** The in-memory form of the `l` records; left out when there are none. */
    rule_uses: z.array(RuleUseSchema).max(LIMITS.rule_uses).optional(),
  })
  .refine((m) => m.health === undefined || (m.health.repo === m.repo && m.health.sha === m.sha), {
    message: "health must name the snapshot's repo and sha",
  })
  .refine((m) => new Set((m.rule_uses ?? []).map((r) => r.rule)).size === (m.rule_uses ?? []).length, {
    message: "rule_uses names a rule once",
  });

// ---- change set

const radiusShape = {
  id: IdSchema,
  hop: z.number().int().min(1),
  tier: z.enum(["direct", "potential", "reachable"]),
  via_hub: z.boolean(),
};
export const RadiusEntrySchema = z.strictObject(radiusShape);
export const RadiusEntryReadSchema = z.object(radiusShape);

const changeSetShape = {
  id: ChangeSetIdSchema,
  repo: RepoSchema,
  source: z.enum(["pr", "branch", "session"]),
  state: z.enum(["proposed", "in_progress", "in_review", "merged"]),
  /** `#<n>` for a pull request, the branch name for a branch, the 12 hex characters of the session id for a session. */
  ref: z.string().min(1).max(250),
  /** The head branch name (for a branch change set it equals `ref`). May be empty. */
  head_ref: z.string().max(250),
  base_branch: z.string().min(1).max(250),
  nodes: z.array(IdSchema).max(LIMITS.nodes),
  /** Present only when the client cut `nodes`: how many there were. */
  nodes_total: nonNegInt.optional(),
  radius: z.array(RadiusEntrySchema).max(LIMITS.radius),
  /** The hop-4-and-over entries before the cut; never less than the reachable entries sent. */
  reachable_total: nonNegInt.optional(),
  estimated: z.boolean(),
  confidence: z.number().min(0).max(1).optional(),
  owner: z.string().min(1).max(100),
  title: z.string().max(300).optional(),
  pr: z.number().int().min(1).optional(),
  head_sha: ShaSchema,
  created_at: IsoSchema,
  updated_at: IsoSchema,
  links: z.array(z.string().min(1).max(LIMITS.link_length)).max(LIMITS.links),
};

/** A change set. The id must name the same repo, and for a pull request the same number as `pr`. */
export const ChangeSetSchema = z
  .strictObject({
    ...changeSetShape,
    /** The in-memory form of the `d` record (not a field of the `c` record). */
    health_delta: HealthDeltaSchema.optional(),
    /** The in-memory form of the `q` record (the `ci` form; not a field of the `c` record). */
    drift_counts: DriftCountsCiSchema.optional(),
    /** The in-memory form of the `x` records (not a field of the `c` record). */
    endpoints: z.array(EndpointRecordSchema).max(LIMITS.endpoint_records_change_set).optional(),
  })
  .refine(
    (cs) => {
      const pr = PR_ID.exec(cs.id);
      const branch = BRANCH_ID.exec(cs.id);
      const session = SESSION_ID.exec(cs.id);
      if (cs.source === "pr")
        return pr !== null && pr[1] === cs.repo && (cs.pr === undefined || Number(pr[2]) === cs.pr);
      if (cs.source === "session") return session !== null && session[1] === cs.repo && session[2] === cs.ref;
      return branch !== null && branch[1] === cs.repo;
    },
    { message: "the id must match source, repo and pr" },
  );
/** The tolerant form, for what a server returns. */
export const ChangeSetReadSchema = z.object({
  ...changeSetShape,
  id: IdSchema,
  radius: z.array(RadiusEntryReadSchema),
});

// ---- collision (computed on the client from two change sets; an upload carries it as `k` records, since version 4)

/** How strongly two open change sets overlap: the same node, a node in the other's near radius, or a distant link. */
export const CollisionTierSchema = z.enum(["direct", "potential", "reachable"]);

/** Two open change sets that overlap. `a` sorts before `b`; `nodes` holds at most 5 ids and `nodes_total` the full count. */
export const CollisionSchema = z.strictObject({
  a: ChangeSetIdSchema,
  b: ChangeSetIdSchema,
  tier: CollisionTierSchema,
  nodes: z.array(IdSchema).max(5),
  nodes_total: nonNegInt,
  /** True only when all the evidence at `tier` came through a collapsed hub; absent otherwise. */
  via_hub: z.boolean().optional(),
  /** True only when both change sets have the same non-empty owner (compared without case); absent otherwise. */
  own: z.boolean().optional(),
  /**
   * Advice only: the id of the change set (always `a` or `b`) that should merge first. Absent for a `reachable` collision.
   * Nothing reads it to block or reorder anything.
   */
  land_first: ChangeSetIdSchema.optional(),
  /** Why: `upstream` (the other change depends on it), `smaller_radius` (fewer consumers) or `older` (opened first). */
  land_first_reason: z.enum(["upstream", "smaller_radius", "older"]).optional(),
});

/**
 * The file the Action's comment step hands to `codeplumb upload --collisions`: the collisions of one pull request and
 * the number there were before the list was cut. Strict, so a file of another shape is refused whole.
 */
export const CollisionsFileSchema = z.strictObject({
  collisions: z.array(CollisionSchema),
  collisions_total: nonNegInt,
});

// ---- descriptions

export const DescriptionSchema = z.strictObject({
  content_key: ContentKeySchema,
  behavior: z.string().max(400),
  search_terms: z.array(z.string().min(1).max(60)).min(1).max(6),
  name_fits: z.boolean(),
  suggested_name: z
    .string()
    .max(80)
    .regex(/^[A-Za-z_$][\w$]*$/)
    .optional(),
  provenance: z.enum(["model", "fallback"]),
  model: z.string().max(100).nullable(),
  prompt_version: z.string().regex(/^p[0-9]+$/),
  created_at: IsoSchema,
});

// ---- overlay (filters, groups, saved views), re-declared so the package needs nothing else

export const SELECTOR_KINDS = [
  "workspace",
  "dir",
  "file",
  "function",
  "method",
  "component",
  "hook",
  "class",
  "type",
  "interface",
  "enum",
  "const",
  "route",
  "endpoint",
  "middleware",
  "table",
] as const;
function buildOverlay(strict: boolean) {
  const obj = (strict ? z.strictObject : z.object) as typeof z.object;
  const selector = z.discriminatedUnion("type", [
    obj({ type: z.literal("glob"), glob: z.string().min(1).max(300) }),
    obj({ type: z.literal("kind"), kind: z.enum(SELECTOR_KINDS) }),
    obj({ type: z.literal("workspace"), workspace: IdSchema }),
    obj({ type: z.literal("ids"), ids: z.array(IdSchema).min(1).max(500) }),
  ]);
  const filterSpec = obj({
    view: z.string().min(1).max(50),
    level: z.enum(["workspaces", "dirs", "files", "symbols"]).optional(),
    focus: IdSchema.optional(),
    hidden: z.array(selector).max(50).default([]),
    groups: z.array(GroupIdSchema).max(50).default([]),
    filters: z.record(z.string().max(100), z.string().max(500)).default({}),
  });
  const group = obj({
    id: GroupIdSchema,
    name: z.string().min(1).max(80),
    selectors: z.array(selector).min(1).max(50),
    /** null: no boundary rule. */
    mayUse: z.array(GroupIdSchema).max(50).nullable().default(null),
  });
  const savedView = obj({ id: GroupIdSchema, name: z.string().min(1).max(80), spec: filterSpec });
  return { selector, filterSpec, group, savedView };
}
const strictOverlay = buildOverlay(true);
const readOverlay = buildOverlay(false);

export const SelectorSchema = strictOverlay.selector;
export const FilterSpecSchema = strictOverlay.filterSpec;
export const GroupSchema = strictOverlay.group;
export const SavedViewSchema = strictOverlay.savedView;
export const GroupReadSchema = readOverlay.group;
export const SavedViewReadSchema = readOverlay.savedView;

// ---- uploads

export const MainCountsSchema = z.strictObject({
  workspaces: z.number().int().min(0).max(LIMITS.workspaces),
  files: z.number().int().min(0).max(LIMITS.files),
  symbols: z.number().int().min(0).max(LIMITS.symbols),
  edges: z.number().int().min(0).max(LIMITS.edges),
  adapter_nodes: z.number().int().min(0).max(LIMITS.adapter_nodes),
  /**
   * The number of `h` records. Present, also as 0, exactly when `committed_at` is sent. Sent only when
   * `supports(serverMax, "health")`.
   */
  health_scopes: z.number().int().min(0).max(LIMITS.health_scopes).optional(),
  /** The number of `x` records. Sent only when `supports(serverMax, "endpoints")`. */
  endpoint_records: z.number().int().min(0).max(LIMITS.endpoint_records).optional(),
  /** The number of `l` records. Sent only when `supports(serverMax, "rule_uses")`. */
  rule_uses: z.number().int().min(0).max(LIMITS.rule_uses).optional(),
});
export const ChangeSetCountsSchema = z.strictObject({
  nodes: z.number().int().min(0).max(LIMITS.nodes),
  radius: z.number().int().min(0).max(LIMITS.radius),
  /**
   * The number of `k` records, at most 50. Present, also as 0, exactly when the client sends the collision list; absent
   * means "collisions unknown", never "none". Sent only when `supports(serverMax, "collisions")`.
   */
  collisions: z.number().int().min(0).max(LIMITS.collisions).optional(),
  /** The number of `d` records, 0 or 1. Sent only when `supports(serverMax, "health")`. */
  health_delta: z.number().int().min(0).max(1).optional(),
  /** The number of `q` records, 0 or 1. Sent only when `supports(serverMax, "drift_counts")`. */
  drift_counts: z.number().int().min(0).max(1).optional(),
  /** The number of `x` records. Sent only when `supports(serverMax, "endpoints")`. */
  endpoint_records: z.number().int().min(0).max(LIMITS.endpoint_records_change_set).optional(),
});

/**
 * Begins an upload: counts only, except that the begin request of a session change set also names its `source` and
 * its `owner` (the signed-in GitHub login), so a server can check the principal before it reads a part. The number
 * of parts is not sent; the client sends it with every part.
 */
export const UploadStartSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("main"),
    sha: ShaSchema,
    counts: MainCountsSchema,
    /** The commit's own time, sent with the health records (and only then); see `FIELD_SINCE.health`. */
    committed_at: CommittedAtSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("change_set"),
    counts: ChangeSetCountsSchema,
    source: z.literal("session").optional(),
    owner: z.string().min(1).max(100).optional(),
  }),
]);

// The records of a part: one NDJSON line each, tagged by `t`.
const { nodes: _nodes, radius: _radius, repo: _repo, ...changeSetHeaderShape } = changeSetShape;
/** The `x` record is the same in a main upload and in a change set, so one schema serves both. */
const EndpointPartRecordSchema = z
  .strictObject({ t: z.literal("x"), ...endpointShape })
  .refine(baseUnreadOnCalls, BASE_UNREAD_MESSAGE);
export const MainRecordSchema = z.discriminatedUnion("t", [
  z.strictObject({ t: z.literal("w"), ...WorkspaceSchema.shape }),
  z.strictObject({ t: z.literal("f"), ...FileSchema.shape }),
  z.strictObject({ t: z.literal("s"), ...SymbolSchema.shape }),
  z.strictObject({ t: z.literal("e"), ...EdgeSchema.shape }),
  z.strictObject({ t: z.literal("a"), ...AdapterNodeSchema.shape }),
  // one health scope of the snapshot, at most 5,000, after the adapter nodes
  z.strictObject({ t: z.literal("h"), ...HealthScopeSchema.shape }),
  // one endpoint a repository serves or calls, at most 20,000, after the adapter nodes
  EndpointPartRecordSchema,
  // how many uses one forbid rule still has, at most 200, after the endpoint records
  z.strictObject({ t: z.literal("l"), ...ruleUseShape }),
]);
export const ChangeSetRecordSchema = z.discriminatedUnion("t", [
  // exactly one, the first line of part 1; its id is the upload's target
  // `collisions_total` is the full number of collisions when the `k` records are the highest 50 of more
  z.strictObject({ t: z.literal("c"), ...changeSetHeaderShape, collisions_total: nonNegInt.optional() }),
  z.strictObject({ t: z.literal("n"), id: IdSchema }),
  z.strictObject({ t: z.literal("r"), ...radiusShape }),
  // one collision of this change set with another open one, at most 50 per upload, after the radius entries
  z.strictObject({ t: z.literal("k"), ...CollisionSchema.shape }),
  // one endpoint the change set serves or calls, at most 2,000, after the collisions
  EndpointPartRecordSchema,
  // the change set's health delta, at most one, after the endpoints
  z.strictObject({ t: z.literal("d"), ...HealthDeltaSchema.shape }),
  // the change set's CI drift counts, at most one, the last record (after `d`)
  z.strictObject({ t: z.literal("q"), ...DriftCountsCiSchema.shape }),
]);
export const PartRecordSchema = z.discriminatedUnion("t", [
  ...MainRecordSchema.options,
  ...ChangeSetRecordSchema.options.filter((option) => option !== EndpointPartRecordSchema),
]);

export const CloseRequestSchema = z
  .strictObject({ merged: z.boolean(), head_sha: ShaSchema.optional() })
  .refine((c) => !c.merged || c.head_sha !== undefined, {
    message: "head_sha is required when merged is true",
    path: ["head_sha"],
  });

export const DescriptionsRequestSchema = z.strictObject({
  repo: RepoSchema,
  descriptions: z.array(DescriptionSchema).max(LIMITS.descriptions),
});

export const DescriptionLookupRequestSchema = z.strictObject({
  repo: RepoSchema,
  content_keys: z.array(ContentKeySchema).min(1).max(LIMITS.descriptions),
});

// ---- responses (tolerant)

export const UploadBegunSchema = z.object({
  upload_id: z.string().regex(/^[0-9a-f]{24}$/),
  part_max_records: z.number().int().min(1),
  part_max_bytes: z.number().int().min(1),
  max_parts: z.number().int().min(1),
});
export const UploadPartResponseSchema = z.object({
  upload_id: z.string(),
  part: z.number().int().min(1),
  status: z.enum(["queued", "loading", "done"]),
});
export const UploadStatusSchema = z.object({
  status: z.enum(["queued", "loading", "done", "failed", "superseded"]),
  error: z.string().max(LIMITS.message).optional(),
  parts: z.object({
    total: nonNegInt,
    received: nonNegInt,
    done: nonNegInt,
    failed: nonNegInt,
  }),
});
export const CloseResponseSchema = z.object({ closed: z.boolean() });
/**
 * How a repo treats team boundary crossings: `warn` (the default) only reports them, `check` makes the Action's job
 * fail on a pull request that crosses one. A response-only field, so an older server that omits it reads as `warn`.
 */
export const BoundaryModeSchema = z.enum(["warn", "check"]);
export type BoundaryMode = z.infer<typeof BoundaryModeSchema>;
/**
 * A review threshold the server sets for a repo: `threshold` approvals (1 to 100), with `mode` `warn` or `block`. A
 * response-only field; a value that does not parse reads as absent (`.catch` in `PullResponseSchema`).
 */
export const SecondApprovalSchema = z.object({
  threshold: z.number().int().min(1).max(100),
  mode: z.enum(["warn", "block"]),
});
export type SecondApproval = z.infer<typeof SecondApprovalSchema>;
export const PullResponseSchema = z.object({
  change_sets: z.array(ChangeSetReadSchema),
  team_views: z.array(SavedViewReadSchema),
  groups: z.array(GroupReadSchema),
  settings: z.object({
    default_view: z.string().optional(),
    boundary_mode: BoundaryModeSchema.default("warn"),
    /**
     * The optional features on for the repo. An absent field is an older server; an empty array means none are on.
     * Strings this version does not know are kept. A value that is not an array of strings reads as absent.
     */
    features: z.array(z.string()).optional().catch(undefined),
    second_approval: SecondApprovalSchema.optional().catch(undefined),
  }),
  next_cursor: z.string().optional(),
  pulled_at: z.string(),
});
export const DescriptionsResponseSchema = z.object({ stored: nonNegInt });

/**
 * The shape of a `Description` for reading: the same fields and checks, but a key this version does not know is
 * dropped instead of failing the record (`DescriptionSchema` is strict, for what a client sends).
 */
export const DescriptionReadSchema = z.object(DescriptionSchema.shape);

/**
 * What the lookup returns: the descriptions the organization has, whatever the repo. A key with none is absent. The
 * records are `unknown` here on purpose: one record that does not fit must not reject the others, so the caller
 * checks each with `DescriptionReadSchema.safeParse` and drops the ones that fail.
 */
export const DescriptionLookupResponseSchema = z.object({ descriptions: z.array(z.unknown()) });
export const SavedResponseSchema = z.object({ saved: z.literal(true) });
export const DeletedResponseSchema = z.object({ deleted: z.boolean() });
export const WhoamiResponseSchema = z.object({
  kind: z.enum(["ci", "user"]),
  org: z.string().optional(),
  user: z.string().optional(),
  role: z.enum(["owner", "admin", "member"]).optional(),
  repo: z.string().optional(),
  repo_connected: z.boolean(),
  protocol: z.number().int().min(1),
});

/**
 * `budget` (409): the server's daily upload capacity is used. The client stops and tries again later.
 * `plan_required` (402): the organization's plan does not include this request. The body may carry more keys
 * (`need`, `reason`); `ErrorSchema` drops them, and the client prints `message`.
 * `fix_kind` and `explanation_invalid` (422, since protocol 10): the bug-origin upload's report is not for a pull
 * request, or its explanation does not belong to the report.
 */
export const ERROR_CODES = [
  "unauthorized",
  "forbidden",
  "not_found",
  "invalid",
  "too_large",
  "conflict",
  "budget",
  "protocol_version",
  "plan_required",
  "fix_kind",
  "explanation_invalid",
] as const;
export const ErrorSchema = z.object({
  error: z.enum(ERROR_CODES),
  message: z.string().max(LIMITS.message),
});

/** Device sign-in answers (outside `/v1`; not in `ROUTES`). */
export const DeviceCodeResponseSchema = z.object({
  device_code: z.string(),
  user_code: z.string(),
  verification_uri: z.string(),
  /** Optional in RFC 8628: the verification URL with the user code already in it. */
  verification_uri_complete: z.string().optional(),
  expires_in: z.number().int(),
  interval: z.number().int(),
});
export const DeviceTokenResponseSchema = z.object({
  access_token: z.string(),
  token_type: z.string(),
  expires_in: z.number().int(),
});

export type MainSnapshot = z.infer<typeof MainSnapshotSchema>;
export type Workspace = z.infer<typeof WorkspaceSchema>;
export type FileNode = z.infer<typeof FileSchema>;
export type SymbolNode = z.infer<typeof SymbolSchema>;
export type AdapterNode = z.infer<typeof AdapterNodeSchema>;
export type Edge = z.infer<typeof EdgeSchema>;
export type RadiusEntry = z.infer<typeof RadiusEntrySchema>;
export type ChangeSet = z.infer<typeof ChangeSetSchema>;
export type ChangeSetRead = z.infer<typeof ChangeSetReadSchema>;
export type CollisionTier = z.infer<typeof CollisionTierSchema>;
export type HealthMetrics = z.infer<typeof HealthMetricsSchema>;
export type HealthScope = z.infer<typeof HealthScopeSchema>;
export type HealthSnapshot = z.infer<typeof HealthSnapshotSchema>;
export type HealthDelta = z.infer<typeof HealthDeltaSchema>;
export type DriftCountRow = z.infer<typeof DriftCountRowSchema>;
export type DriftCounts = z.infer<typeof DriftCountsSchema>;
export type EndpointRecord = z.infer<typeof EndpointRecordSchema>;
export type RuleUse = z.infer<typeof RuleUseSchema>;
export type CrossRepoKey = z.infer<typeof CrossRepoKeySchema>;
export type CrossRepoRequest = z.infer<typeof CrossRepoRequestSchema>;
export type CrossRepoMatch = z.infer<typeof CrossRepoMatchSchema>;
export type CrossRepoResponse = z.infer<typeof CrossRepoResponseSchema>;
export type Collision = z.infer<typeof CollisionSchema>;
export type CollisionsFile = z.infer<typeof CollisionsFileSchema>;
export type Description = z.infer<typeof DescriptionSchema>;
export type Selector = z.infer<typeof SelectorSchema>;
export type FilterSpec = z.infer<typeof FilterSpecSchema>;
export type Group = z.infer<typeof GroupSchema>;
export type SavedView = z.infer<typeof SavedViewSchema>;
export type UploadStart = z.infer<typeof UploadStartSchema>;
export type MainRecord = z.infer<typeof MainRecordSchema>;
export type ChangeSetRecord = z.infer<typeof ChangeSetRecordSchema>;
export type PartRecord = z.infer<typeof PartRecordSchema>;
export type CloseRequest = z.infer<typeof CloseRequestSchema>;
export type DescriptionLookupRequest = z.infer<typeof DescriptionLookupRequestSchema>;
export type DescriptionLookupResponse = z.infer<typeof DescriptionLookupResponseSchema>;
export type DescriptionRead = z.infer<typeof DescriptionReadSchema>;
export type DescriptionsRequest = z.infer<typeof DescriptionsRequestSchema>;
export type UploadBegun = z.infer<typeof UploadBegunSchema>;
export type UploadPartResponse = z.infer<typeof UploadPartResponseSchema>;
export type UploadStatus = z.infer<typeof UploadStatusSchema>;
export type CloseResponse = z.infer<typeof CloseResponseSchema>;
export type PullResponse = z.infer<typeof PullResponseSchema>;
export type WhoamiResponse = z.infer<typeof WhoamiResponseSchema>;
export type ErrorCode = (typeof ERROR_CODES)[number];
export type ErrorBody = z.infer<typeof ErrorSchema>;
