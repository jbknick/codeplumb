/**
 * Reads Claude Code session transcripts and returns numbers only. A pattern, command, path or session id stays in
 * memory: nothing of a line is returned, printed or written, and a line that does not parse is only counted.
 */
import { spawnSync } from "node:child_process";
import { createReadStream, existsSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { classify, IDENTIFIER } from "./calls.js";

/** The share bar is not passed with a smaller sample, whatever the share is. */
export const MIN_SEARCH_CALLS = 500;
export const SHARE_BAR = 0.2;

export interface Where {
  /** The directory of checkouts that exist, decided by their `origin` remote: `owner/name`. */
  remote: string;
  /** Directories known to have held checkouts of that repository; decides a directory that is gone. */
  roots: string[];
}

export type Verdict = "public" | "other" | "gone";

/**
 * Whether a working directory is in a checkout of the repository. A directory that exists is decided by its `origin`
 * remote. One that is gone counts only under a known root, and is otherwise dropped as unknown.
 */
export function directoryCheck(where: Where): (cwd: string) => Verdict {
  const known = new Map<string, Verdict>();
  const slug = where.remote.replace(/[.\\]/g, "\\$&");
  const origin = new RegExp(`[:/]${slug}(\\.git)?/?$`, "i");
  const roots = where.roots.map((r) => resolve(r));
  return (cwd) => {
    let verdict = known.get(cwd);
    if (verdict !== undefined) return verdict;
    if (existsSync(cwd)) {
      const r = spawnSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      verdict = r.status === 0 && origin.test(r.stdout.trim()) ? "public" : "other";
    } else {
      const dir = resolve(cwd);
      verdict = roots.some((root) => dir === root || dir.startsWith(root + sep)) ? "public" : "gone";
    }
    known.set(cwd, verdict);
    return verdict;
  };
}

/** The `.jsonl` files of the project folders whose name matches one of `folders` (`*` matches anything). */
export function transcriptFiles(projects: string, folders: string[]): string[] {
  const patterns = folders.map(
    (f) =>
      new RegExp(
        `^${f
          .split("*")
          .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*")}$`,
      ),
  );
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
    }
  };
  for (const entry of readdirSync(projects, { withFileTypes: true })) {
    if (entry.isDirectory() && patterns.some((p) => p.test(entry.name))) walk(join(projects, entry.name));
  }
  return files.sort();
}

interface ByTool {
  grep: number;
  glob: number;
  bash: number;
}

export interface ShareResult {
  transcript_files: number;
  lines_read: number;
  lines_unparsed: number;
  repeated_calls_skipped: number;
  dropped_other_directory: number;
  dropped_gone_directory: number;
  dropped_no_directory: number;
  sessions: number;
  /** UTC dates as yyyymmdd. */
  first_day: number | null;
  last_day: number | null;
  search_calls: number;
  search_calls_by_tool: ByTool;
  identifier_calls: number;
  symbol_calls: number;
  symbol_calls_by_tool: ByTool;
  share: number | null;
  share_bar: number;
  min_search_calls: number;
  /** 1 when the sample is large enough and the share reaches the bar. */
  share_passed: 0 | 1;
  /** Outside the bar: Bash calls that run grep or rg chained, piped or substituted. */
  compound_calls_reading_files: number;
  compound_calls_filtering_a_pipe: number;
}

export async function measureShare(
  files: string[],
  symbols: ReadonlySet<string>,
  inRepo: (cwd: string) => Verdict,
): Promise<ShareResult> {
  const zero = (): ByTool => ({ grep: 0, glob: 0, bash: 0 });
  const result: ShareResult = {
    transcript_files: files.length,
    lines_read: 0,
    lines_unparsed: 0,
    repeated_calls_skipped: 0,
    dropped_other_directory: 0,
    dropped_gone_directory: 0,
    dropped_no_directory: 0,
    sessions: 0,
    first_day: null,
    last_day: null,
    search_calls: 0,
    search_calls_by_tool: zero(),
    identifier_calls: 0,
    symbol_calls: 0,
    symbol_calls_by_tool: zero(),
    share: null,
    share_bar: SHARE_BAR,
    min_search_calls: MIN_SEARCH_CALLS,
    share_passed: 0,
    compound_calls_reading_files: 0,
    compound_calls_filtering_a_pipe: 0,
  };
  // A resumed or forked session repeats the calls of the one before it: each call id counts once.
  const seen = new Set<string>();
  const sessions = new Set<string>();

  const take = (line: string): void => {
    result.lines_read++;
    if (!line.includes('"tool_use"')) return;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      result.lines_unparsed++;
      return;
    }
    const content = (entry?.message as { content?: unknown } | undefined)?.content;
    if (entry?.type !== "assistant" || !Array.isArray(content)) return;
    for (const block of content as { type?: string; id?: string; name?: string; input?: unknown }[]) {
      if (block?.type !== "tool_use") continue;
      const call = classify(block.name ?? "", block.input);
      if (!call) continue;
      if (block.id !== undefined) {
        if (seen.has(block.id)) {
          result.repeated_calls_skipped++;
          continue;
        }
        seen.add(block.id);
      }
      if (typeof entry.cwd !== "string") {
        result.dropped_no_directory++;
        continue;
      }
      const verdict = inRepo(entry.cwd);
      if (verdict === "other") result.dropped_other_directory++;
      else if (verdict === "gone") result.dropped_gone_directory++;
      if (verdict !== "public") continue;
      if (typeof entry.sessionId === "string") sessions.add(entry.sessionId);
      const day = Number(
        String(entry.timestamp ?? "")
          .slice(0, 10)
          .replaceAll("-", ""),
      );
      if (Number.isInteger(day) && day > 0) {
        result.first_day = Math.min(result.first_day ?? day, day);
        result.last_day = Math.max(result.last_day ?? day, day);
      }
      if (call.type === "compound") {
        if (call.filter) result.compound_calls_filtering_a_pipe++;
        else result.compound_calls_reading_files++;
        continue;
      }
      result.search_calls++;
      result.search_calls_by_tool[call.tool]++;
      if (call.pattern === null || !IDENTIFIER.test(call.pattern)) continue;
      result.identifier_calls++;
      if (!symbols.has(call.pattern)) continue;
      result.symbol_calls++;
      result.symbol_calls_by_tool[call.tool]++;
    }
  };

  for (const file of files) {
    for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity }))
      take(line);
  }
  result.sessions = sessions.size;
  if (result.search_calls > 0) result.share = result.symbol_calls / result.search_calls;
  result.share_passed = result.search_calls >= MIN_SEARCH_CALLS && (result.share ?? 0) >= SHARE_BAR ? 1 : 0;
  return result;
}
