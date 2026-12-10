import { BUILTIN_EXCLUDES, matchesAny } from "../config/index.js";
import { IGNORE_MAX_DROP, IGNORE_MAX_GLOB, type IgnoreEntry } from "./schema.js";

/** Example paths of the files an ignore may never hide: manifests and rule files. */
const PROTECTED_SAMPLES: readonly string[] = [
  "package.json",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "Cargo.toml",
  "App.csproj",
  "pyproject.toml",
  "deps.edn",
  "tsconfig.json",
  "tsconfig.base.json",
  ".codeplumb/rules.json",
  ".codeplumb/ignore.json",
  ".codeplumb/recipe.json",
  ".codeplumb/recipe.lock.json",
];

/** The samples again, one directory down, so `**\/package.json`-style globs are caught. */
const PROTECTED_NESTED: readonly string[] = PROTECTED_SAMPLES.filter((s) => !s.startsWith(".codeplumb/")).map(
  (s) => `packages/app/${s}`,
);

/**
 * Why a glob is not allowed in `ignore.json`, or null when it is. Pure string checks: globs only, repo-relative, no
 * `..`, NUL, control characters, backslashes, a leading `-` (or a segment starting with `-`), absolute paths, `!`
 * negation (an ignore never un-excludes a built-in or sensitive exclude), manifests or rule files.
 */
export function globRefusal(glob: string): string | null {
  if (glob.length === 0) return "empty glob";
  if (glob.length > IGNORE_MAX_GLOB) return `glob longer than ${IGNORE_MAX_GLOB} characters`;
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charCodeAt(i);
    if (c === 0) return "glob contains NUL";
    if (c < 32 || c === 127) return "glob contains a control character";
  }
  if (glob.includes("\\")) return "glob contains a backslash (use /)";
  if (glob.startsWith("-")) return "glob starts with -";
  if (glob.startsWith("!"))
    return "negated globs are not allowed (an ignore cannot un-exclude a built-in exclude)";
  if (
    glob.startsWith("/") ||
    glob.startsWith("~") ||
    (glob.length > 1 && glob[1] === ":" && /[A-Za-z]/.test(glob[0] ?? ""))
  ) {
    return "glob is an absolute path (use a repo-relative glob)";
  }
  for (const seg of glob.split("/")) {
    if (seg === "..") return "glob contains .. (must stay inside the repo)";
    if (seg.startsWith("-")) return "glob has a segment starting with -";
  }
  const hit = [...PROTECTED_SAMPLES, ...PROTECTED_NESTED].find((s) => matchesAny([glob], s));
  if (hit !== undefined) return `glob would exclude ${hit}: manifests and rule files are never ignored`;
  return null;
}

/** True when a built-in or sensitive exclude already covers the path (an entry for it is redundant, never an override). */
export function coveredByBuiltin(glob: string): boolean {
  return matchesAny(BUILTIN_EXCLUDES, glob);
}

export type SetCheck =
  | { ok: true; dropped: number; total: number }
  | { ok: false; reason: string; dropped: number; total: number };

/**
 * Checks a whole set against the indexable files it would apply to (`paths`, repo-relative, before any ignore). Refuses
 * when an entry fails `globRefusal` or when more than 60% of the files would be dropped; the refusal carries the counts.
 */
export function checkIgnoreSet(entries: readonly IgnoreEntry[], paths: readonly string[]): SetCheck {
  const total = paths.length;
  for (const e of entries) {
    const why = globRefusal(e.glob);
    if (why !== null) return { ok: false, reason: `${e.glob}: ${why}`, dropped: 0, total };
  }
  const globs = entries.map((e) => e.glob);
  let dropped = 0;
  if (globs.length > 0) for (const p of paths) if (matchesAny(globs, p)) dropped++;
  if (total > 0 && dropped / total > IGNORE_MAX_DROP) {
    return {
      ok: false,
      reason: `would drop ${dropped} of ${total} indexable files (over ${IGNORE_MAX_DROP * 100}%)`,
      dropped,
      total,
    };
  }
  return { ok: true, dropped, total };
}
