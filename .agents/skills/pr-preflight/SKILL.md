---
name: pr-preflight
description: >-
  Run the full pre-PR verification checklist for CodePlumb changes: spec alignment,
  toolchain and version sync, Biome lint, TypeScript build, tests, explorer e2e
  when applicable, README currency, and private-data hygiene.
---

# CodePlumb PR Preflight

Use this workflow before opening or updating a pull request in this repository (the `check` and `dco` workflows run on PRs; `check` does not run the explorer e2e tests).

## Steps

1. Inspect changed files:
   Run `git status --short` and `git diff --stat origin/main...HEAD`.
2. Audit repo rules:
   - Confirm no private repo code, descriptions, graph dumps, or screenshots are staged or tracked (private eval data belongs only in `evals/private/`).
   - Confirm any new dependencies are listed in `docs/SPEC.md` section 2.
   - If a contract changed, confirm `docs/SPEC.md` is updated in the same PR.
   - If user-visible commands, views, or behavior changed, confirm `README.md` is updated.
   - Confirm no unintended version bumps in `package.json` or plugin manifests.
3. Run targeted checks:
   - Run `npx biome check <changed files>`, `npx tsc -b` if code changed, and `npx vitest run <touched folders>`.
   - The `check` workflow runs the full `pnpm check`; run it yourself only when asked.
4. Explorer e2e (if `packages/explorer` or mock data changed):
   - Run `pnpm build && pnpm --filter @codeplumb/explorer e2e`.
   - Confirm 0 failed and revert unintended diffs under `docs/milestones/screenshots/`.
5. Report results:
   Summarize what changed, exact commands run with pass/fail counts, and any spec updates or deviations from the brief.
