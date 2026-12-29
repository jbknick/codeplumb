import type { Lang } from "../../types.js";
import {
  type LinterInventory,
  type LinterInventoryOptions,
  type LinterTool,
  linterInventory,
  type PackageManager,
} from "./inventory.js";

/** A pinned install command from a fixed table (never built from repository text). */
export interface CatalogInstall {
  command: string[];
  source: string;
  needs: string[];
}

/** One curated linter or plugin entry that `codeplumb rules suggest` and rules audit can offer. */
export interface LinterCatalogEntry {
  id: string;
  tool: LinterTool;
  langs: Lang[];
  packages: { name: string; version: string }[];
  purpose: string;
  rules: string[];
  config_hint: string;
  url: string;
  install?: CatalogInstall;
  manual?: string;
}

const jsDevInstall = (pm: PackageManager | undefined, specs: string[]): CatalogInstall => {
  switch (pm) {
    case "pnpm":
      return { command: ["pnpm", "add", "-D", ...specs], source: "npm", needs: ["pnpm"] };
    case "yarn":
      return { command: ["yarn", "add", "-D", ...specs], source: "npm", needs: ["yarn"] };
    case "bun":
      return { command: ["bun", "add", "-d", ...specs], source: "npm", needs: ["bun"] };
    default:
      return { command: ["npm", "install", "-D", ...specs], source: "npm", needs: ["npm"] };
  }
};

/** Fixed catalog of well-maintained, permissively licensed linters and plugins. */
export const LINTER_CATALOG: readonly LinterCatalogEntry[] = [
  {
    id: "typescript-eslint",
    tool: "eslint",
    langs: ["typescript"],
    packages: [{ name: "typescript-eslint", version: "8.26.0" }],
    purpose: "TypeScript-aware ESLint rules for type safety, async handling, and dead code.",
    rules: [
      "@typescript-eslint/no-explicit-any",
      "@typescript-eslint/no-floating-promises",
      "@typescript-eslint/no-misused-promises",
      "@typescript-eslint/no-unused-vars",
      "@typescript-eslint/consistent-type-imports",
      "@typescript-eslint/await-thenable",
      "@typescript-eslint/no-non-null-assertion",
      "@typescript-eslint/switch-exhaustiveness-check",
    ],
    config_hint: "Add `...tseslint.configs.recommended` in eslint.config.mjs.",
    url: "https://typescript-eslint.io/",
    install: { command: ["npm", "install", "-D", "typescript-eslint@8.26.0"], source: "npm", needs: ["npm"] },
  },
  {
    id: "eslint-plugin-import-x",
    tool: "eslint",
    langs: ["typescript"],
    packages: [{ name: "eslint-plugin-import-x", version: "4.6.1" }],
    purpose: "Import ordering, cycle detection, and module boundary hygiene for JS/TS.",
    rules: [
      "import-x/no-cycle",
      "import-x/no-unresolved",
      "import-x/no-duplicates",
      "import-x/order",
      "import-x/no-default-export",
      "import-x/no-extraneous-dependencies",
    ],
    config_hint: "Register `importX` plugin and rules in eslint.config.mjs.",
    url: "https://github.com/un-ts/eslint-plugin-import-x",
    install: {
      command: ["npm", "install", "-D", "eslint-plugin-import-x@4.6.1"],
      source: "npm",
      needs: ["npm"],
    },
  },
  {
    id: "eslint-plugin-react-hooks",
    tool: "eslint",
    langs: ["typescript"],
    packages: [{ name: "eslint-plugin-react-hooks", version: "5.2.0" }],
    purpose: "Enforce React Rules of Hooks and exhaustive effect dependencies.",
    rules: ["react-hooks/rules-of-hooks", "react-hooks/exhaustive-deps"],
    config_hint: "Register `reactHooks` plugin in eslint.config.mjs.",
    url: "https://react.dev/reference/eslint-plugin-react-hooks",
    install: {
      command: ["npm", "install", "-D", "eslint-plugin-react-hooks@5.2.0"],
      source: "npm",
      needs: ["npm"],
    },
  },
  {
    id: "eslint-plugin-jsx-a11y",
    tool: "eslint",
    langs: ["typescript"],
    packages: [{ name: "eslint-plugin-jsx-a11y", version: "6.10.2" }],
    purpose: "Static accessibility checks on JSX elements.",
    rules: [
      "jsx-a11y/alt-text",
      "jsx-a11y/anchor-is-valid",
      "jsx-a11y/click-events-have-key-events",
      "jsx-a11y/no-static-element-interactions",
      "jsx-a11y/label-has-associated-control",
    ],
    config_hint: "Register `jsxA11y` plugin in eslint.config.mjs.",
    url: "https://github.com/jsx-eslint/eslint-plugin-jsx-a11y",
    install: {
      command: ["npm", "install", "-D", "eslint-plugin-jsx-a11y@6.10.2"],
      source: "npm",
      needs: ["npm"],
    },
  },
  {
    id: "eslint-plugin-unicorn",
    tool: "eslint",
    langs: ["typescript"],
    packages: [{ name: "eslint-plugin-unicorn", version: "56.0.1" }],
    purpose: "Modern JS/TS best practices and bug-prevention rules.",
    rules: [
      "unicorn/prefer-node-protocol",
      "unicorn/no-null",
      "unicorn/prefer-at",
      "unicorn/no-array-reduce",
      "unicorn/throw-new-error",
      "unicorn/prefer-ternary",
    ],
    config_hint: "Register `unicorn` plugin in eslint.config.mjs.",
    url: "https://github.com/sindresorhus/eslint-plugin-unicorn",
    install: {
      command: ["npm", "install", "-D", "eslint-plugin-unicorn@56.0.1"],
      source: "npm",
      needs: ["npm"],
    },
  },
  {
    id: "biome",
    tool: "biome",
    langs: ["typescript"],
    packages: [{ name: "@biomejs/biome", version: "1.9.4" }],
    purpose: "Fast all-in-one formatter and linter for TypeScript and JavaScript.",
    rules: [
      "suspicious/noExplicitAny",
      "correctness/noUnusedVariables",
      "correctness/useExhaustiveDependencies",
      "style/useImportType",
      "style/useNodejsImportProtocol",
      "security/noDangerouslySetInnerHtml",
    ],
    config_hint: "Run `biome init` to create biome.json.",
    url: "https://biomejs.dev/",
    install: { command: ["npm", "install", "-D", "@biomejs/biome@1.9.4"], source: "npm", needs: ["npm"] },
  },
  {
    id: "ruff",
    tool: "ruff",
    langs: ["python"],
    packages: [{ name: "ruff", version: "0.9.9" }],
    purpose: "Fast Python linter covering pyflakes, pycodestyle, isort, bugbear, and bandit rules.",
    rules: ["F401", "F841", "B006", "B904", "E501", "I001", "S101", "UP006", "SIM102", "N802"],
    config_hint: "Configure `[tool.ruff.lint]` in pyproject.toml or ruff.toml.",
    url: "https://docs.astral.sh/ruff/",
    install: { command: ["pip", "install", "ruff==0.9.9"], source: "pypi", needs: ["pip"] },
  },
  {
    id: "golangci-lint",
    tool: "golangci-lint",
    langs: ["go"],
    packages: [{ name: "github.com/golangci/golangci-lint/cmd/golangci-lint", version: "v1.64.5" }],
    purpose: "Fast Go meta-linter bundling errcheck, staticcheck, govet, revive, and gosec.",
    rules: ["errcheck", "govet", "staticcheck", "ineffassign", "unused", "revive", "gosec", "errorlint"],
    config_hint: "Add `.golangci.yml` at the repository root.",
    url: "https://golangci-lint.run/",
    install: {
      command: ["go", "install", "github.com/golangci/golangci-lint/cmd/golangci-lint@v1.64.5"],
      source: "proxy.golang.org",
      needs: ["go"],
    },
  },
  {
    id: "clippy",
    tool: "clippy",
    langs: ["rust"],
    packages: [{ name: "clippy", version: "toolchain" }],
    purpose: "Official Rust linter for correctness, idiomatic style, and performance.",
    rules: [
      "clippy::unwrap_used",
      "clippy::expect_used",
      "clippy::panic",
      "clippy::needless_return",
      "clippy::clone_on_copy",
      "clippy::large_enum_variant",
    ],
    config_hint: "Configure `[lints.clippy]` in Cargo.toml or clippy.toml.",
    url: "https://doc.rust-lang.org/clippy/",
    install: { command: ["rustup", "component", "add", "clippy"], source: "rustup", needs: ["rustup"] },
  },
  {
    id: "clj-kondo",
    tool: "clj-kondo",
    langs: ["clojure"],
    packages: [{ name: "clj-kondo", version: "2025.01.16" }],
    purpose: "Static analyzer and linter for Clojure, ClojureScript, and EDN.",
    rules: [
      "unused-namespace",
      "unused-binding",
      "unresolved-symbol",
      "redefined-var",
      "shadowed-var",
      "missing-docstring",
    ],
    config_hint: "Add `.clj-kondo/config.edn` at the repository root.",
    url: "https://github.com/clj-kondo/clj-kondo",
    install: {
      command: ["brew", "install", "borkdude/brew/clj-kondo"],
      source: "homebrew",
      needs: ["brew"],
    },
  },
  {
    id: "checkstyle",
    tool: "checkstyle",
    langs: ["java"],
    packages: [{ name: "com.puppycrawl.tools:checkstyle", version: "10.21.4" }],
    purpose: "Java coding standard and static rule checker.",
    rules: ["UnusedImports", "NeedBraces", "JavadocMethod", "FinalLocalVariable", "EmptyBlock"],
    config_hint: "Configure checkstyle.xml and the Maven/Gradle checkstyle plugin.",
    url: "https://checkstyle.org/",
    manual:
      "Add the Maven maven-checkstyle-plugin or Gradle checkstyle plugin with checkstyle 10.21.4 and a checkstyle.xml config.",
  },
  {
    id: "dotnet-analyzers",
    tool: "dotnet-analyzers",
    langs: ["csharp"],
    packages: [{ name: "Microsoft.CodeAnalysis.NetAnalyzers", version: "built-in" }],
    purpose: "Built-in Roslyn analyzers for C# reliability, security, and style rules.",
    rules: ["CA1062", "CA1822", "CA2000", "CA2007", "IDE0005", "IDE0052"],
    config_hint: "Enable `<AnalysisLevel>latest-recommended</AnalysisLevel>` in Directory.Build.props.",
    url: "https://learn.microsoft.com/en-us/dotnet/fundamentals/code-analysis/overview",
    manual:
      "Enable built-in .NET analyzers in Directory.Build.props or .csproj with <EnableNETAnalyzers>true</EnableNETAnalyzers> and configure severities in .editorconfig.",
  },
];

export interface LinterSuggestionResult {
  languages: Lang[];
  packageManager?: PackageManager;
  suggestions: LinterCatalogEntry[];
}

/**
 * Returns curated linter/plugin catalog entries for the repository's detected languages that are not already installed
 * or declared. Never installs anything and never reads untrusted config as code.
 */
export function suggestLinters(
  root: string,
  options: LinterInventoryOptions & { inventory?: LinterInventory } = {},
): LinterSuggestionResult {
  const inv = options.inventory ?? linterInventory(root, options);
  const repoLangs = new Set(inv.languages.map((l) => l.lang));
  const installedTools = new Set(
    inv.linters.filter((l) => l.declared || l.binary !== undefined).map((l) => l.tool),
  );

  const suggestions: LinterCatalogEntry[] = [];
  for (const entry of LINTER_CATALOG) {
    if (!entry.langs.some((l) => repoLangs.has(l))) continue;
    // Suggest ESLint plugins even when eslint itself is installed; skip base tools already installed/declared.
    const isEslintPlugin = entry.tool === "eslint" && entry.id !== "eslint";
    if (!isEslintPlugin && installedTools.has(entry.tool)) continue;
    if (entry.tool === "biome" && installedTools.has("biome")) continue;

    if (entry.install && entry.install.source === "npm") {
      const specs = entry.packages.map((p) => `${p.name}@${p.version}`);
      suggestions.push({
        ...entry,
        install: jsDevInstall(inv.packageManager, specs),
      });
    } else {
      suggestions.push(entry);
    }
  }

  return {
    languages: [...repoLangs].sort(),
    ...(inv.packageManager === undefined ? {} : { packageManager: inv.packageManager }),
    suggestions,
  };
}
