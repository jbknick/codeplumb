# CodePlumb

Local-first skills and agents that keep your codebase healthy and stop architecture drift, duplicate code, suppressions, and parallel-branch collisions before CI.

- **Website & Docs:** https://codeplumb.dev/install/
- **Source:** https://github.com/jbknick/codeplumb
- **Support:** hello@codeplumb.dev
- **License:** Apache-2.0

## What it does

- **Guides before edits:** Infers import boundaries into `.codeplumb/rules.json` (or imports rules from ESLint, dependency-cruiser, Nx, import-linter, ArchUnit, or Sonar) and briefs your agent via `codeplumb_rules_for`.
- **Catches drift locally:** Detects boundary breaks, new import cycles, exact and near-duplicate functions, newly introduced suppressions (`@ts-ignore`, `eslint-disable`, `# noqa`), and parallel-branch collisions.
- **Multi-hop blast radius & codebase map:** Traces downstream callers, endpoints, and tables across 8 languages (TypeScript, JavaScript, Go, Python, Rust, C#, Clojure, Java) with local AST + optional SCIP indexing.

## Requirements

- Node.js 26

## Privacy & Data Handling

- Indexing, MCP tools, and the local explorer run entirely on your machine with **zero model calls** and no API key required.
- Secret files (`.env*`, `*.pem`, `*.key`, `credentials*`) are never read or indexed.
- The local explorer binds strictly to `127.0.0.1` and requires a per-run token.
- Anonymous usage analytics are sent to PostHog (US) unless you opt out: a random install ID, which CodePlumb tools and commands run, how often tools fail (an error code only), the plugin version, your OS and coding agent, and your organization's short name if you are signed in to CodePlumb Teams. `init` asks first, and nothing is sent before you are told. Turn them off with `codeplumb telemetry off`, `CODEPLUMB_TELEMETRY=off` or `DO_NOT_TRACK=1`.
- No source code or repository contents are transmitted externally by default. Full privacy policy: https://codeplumb.dev/privacy/
