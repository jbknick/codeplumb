import fs from "node:fs";
import path from "node:path";
import {
  type CodePlumbPaths,
  INDEXER_LANGS,
  INDEXERS,
  type IndexerLang,
  indexableCandidates,
  indexerLangOf,
  languageOfPath,
  loadConfig,
  openStore,
} from "@codeplumb/core";
import { findOnPath } from "../setup/detect.js";
import { type CheckResult, type Install, pass, warn } from "./report.js";

/** The harness column of every row `doctor --deps` prints. */
export const DEPS_HARNESS = "precise";

interface IndexerInstall {
  /** The pinned command (spec section 11); a fixed table, never built from repo content. */
  install?: Install;
  /** Text for a language with no command to run. */
  manual?: string;
}

/** Pinned versions are the ones of the spec section 11 indexer table. Java has no command: it needs a JDK and coursier. */
const INSTALLS: Record<IndexerLang, IndexerInstall> = {
  ts: {
    install: {
      command: ["npm", "i", "-g", "@sourcegraph/scip-typescript@0.6.2"],
      source: "npm",
      url: "https://github.com/sourcegraph/scip-typescript",
      approxMb: 20,
      needs: ["npm"],
    },
  },
  python: {
    install: {
      command: ["npm", "i", "-g", "@sourcegraph/scip-python@0.6.8"],
      source: "npm",
      url: "https://github.com/sourcegraph/scip-python",
      approxMb: 40,
      needs: ["npm"],
    },
  },
  go: {
    install: {
      command: ["go", "install", "github.com/scip-code/scip-go/cmd/scip-go@v0.2.10"],
      source: "proxy.golang.org",
      url: "https://github.com/sourcegraph/scip-go",
      approxMb: 30,
      needs: ["go"],
    },
  },
  csharp: {
    install: {
      command: ["dotnet", "tool", "install", "-g", "scip-dotnet", "--version", "0.2.16"],
      source: "nuget",
      url: "https://github.com/sourcegraph/scip-dotnet",
      approxMb: 20,
      needs: ["dotnet"],
    },
  },
  rust: {
    install: {
      command: ["rustup", "component", "add", "rust-analyzer"],
      source: "rustup",
      url: "https://rust-analyzer.github.io/",
      approxMb: 150,
      needs: ["rustup"],
    },
  },
  java: {
    manual:
      "Install a JDK, then bootstrap scip-java 0.12.3 with coursier (com.sourcegraph:scip-java_2.13); see https://sourcegraph.github.io/scip-java/ and docs/SPEC.md section 11.",
  },
};

/** A file path that exists and is executable. */
function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The indexer binary of a language, found the way `runIndexers` finds it: `CODEPLUMB_SCIP_<LANG>` when set (an absolute
 * path that is executable, or a bare name on PATH), else the indexer's own name on PATH. Reads `env`, never `process.env`.
 */
export function resolveIndexer(lang: IndexerLang, env: NodeJS.ProcessEnv): string | undefined {
  const override = env[`CODEPLUMB_SCIP_${lang.toUpperCase()}`];
  if (override)
    return path.isAbsolute(override)
      ? executable(override)
        ? override
        : undefined
      : findOnPath(override, env);
  return findOnPath(INDEXERS[lang].binary, env);
}

/** The indexer languages of the repo: those in the store when it has files, else those of the files git knows. */
export function neededLanguages(paths: CodePlumbPaths): IndexerLang[] {
  const found = new Set<IndexerLang>();
  const add = (langId: string | undefined): void => {
    const l = langId === undefined ? undefined : indexerLangOf(langId);
    if (l) found.add(l);
  };
  let stored = false;
  if (fs.existsSync(paths.dbPath)) {
    try {
      const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
      try {
        const files = store.mainFiles();
        stored = files.length > 0;
        for (const f of files) add(f.lang);
      } finally {
        store.close();
      }
    } catch {
      stored = false; // unreadable or stale: fall back to looking at the files
    }
  }
  if (!stored) {
    const repos =
      paths.workspace.repos.length > 0 ? paths.workspace.repos : [{ name: paths.repo, root: paths.root }];
    for (const r of repos) {
      const config = loadConfig({ ...paths, root: r.root, repo: r.name });
      for (const p of indexableCandidates(r.root, config)) add(languageOfPath(p)?.id);
    }
  }
  return INDEXER_LANGS.filter((l) => found.has(l));
}

/** One row per needed language (plus a `<lang>-toolchain` WARN when the install command's tool is missing too). */
export function depChecks(langs: readonly IndexerLang[], env: NodeJS.ProcessEnv): CheckResult[] {
  const out: CheckResult[] = [];
  for (const lang of langs) {
    const binary = INDEXERS[lang].binary;
    const found = resolveIndexer(lang, env);
    if (found) {
      out.push(pass(DEPS_HARNESS, lang, `${binary} found at ${found}`));
      continue;
    }
    const { install, manual } = INSTALLS[lang];
    const detail = `${binary} not found; ${lang} gets no precise edges until it is installed (precise mode is optional)`;
    const missingTool = install?.needs?.find((t) => findOnPath(t, env) === undefined);
    if (install === undefined) {
      out.push(warn(DEPS_HARNESS, lang, detail, manual));
    } else if (missingTool !== undefined) {
      out.push(
        warn(
          DEPS_HARNESS,
          lang,
          detail,
          `Install ${missingTool} first, then run: ${install.command.join(" ")}`,
        ),
      );
      out.push(
        warn(
          DEPS_HARNESS,
          `${lang}-toolchain`,
          `${missingTool} is not on PATH, so ${binary} cannot be installed yet`,
          `Install ${missingTool} yourself; CodePlumb does not install toolchains.`,
        ),
      );
    } else {
      out.push(warn(DEPS_HARNESS, lang, detail, install.command.join(" "), install));
    }
  }
  return out;
}

/** `doctor --deps`: the dependency checks of the repo the command runs in. */
export const runDepChecks = (paths: CodePlumbPaths, env: NodeJS.ProcessEnv): CheckResult[] =>
  depChecks(neededLanguages(paths), env);
