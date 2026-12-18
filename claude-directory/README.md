# CodePlumb

Local-first MCP server, skills, and agents that keep your codebase healthy and stop architecture drift, duplicate code, suppressions, and parallel-branch collisions before CI.

- **Website & Docs:** https://codeplumb.dev/install/
- **Source:** https://github.com/jbknick/codeplumb
- **Support:** hello@codeplumb.dev
- **License:** AGPL-3.0-only

## What it does

- **Guides before edits:** Infers import boundaries into `.codeplumb/rules.json` (or imports rules from ESLint, dependency-cruiser, Nx, import-linter, ArchUnit, or Sonar) and briefs your agent via `codeplumb_rules_for`.
- **Catches drift locally:** Detects boundary breaks, new import cycles, exact and near-duplicate functions, newly introduced suppressions (`@ts-ignore`, `eslint-disable`, `# noqa`), and parallel-branch collisions.
- **Multi-hop blast radius & codebase map:** Traces downstream callers, endpoints, and tables across 8 languages (TypeScript, JavaScript, Go, Python, Rust, C#, Clojure, Java) with local AST + optional SCIP indexing.

## Requirements

- Node.js 26 (`npx -y codeplumb mcp`)
- For full turn-end hooks across harnesses, run `npx -y codeplumb setup && codeplumb doctor`.

## Privacy & Data Handling

- Indexing, MCP tools, and the local explorer run entirely on your machine with **zero model calls** and no API key required.
- Secret files (`.env*`, `*.pem`, `*.key`, `credentials*`) are never read or indexed.
- The local explorer binds strictly to `127.0.0.1` and requires a per-run token.
- No source code or repository contents are transmitted externally. Full privacy policy: https://codeplumb.dev/privacy/
