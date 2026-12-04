---
name: explorer-verify
description: >-
  Build and verify changes to packages/explorer with unit tests, Playwright e2e
  tests, screenshot hygiene, and optional README media regeneration.
---

# Explorer Verification

Use this workflow whenever editing `packages/explorer/` (server, web UI, canvases, or mock data).

## Steps

1. Run explorer unit/component tests:
   `pnpm --filter @codeplumb/explorer test`
2. Build the bundle and web app:
   `pnpm build`
3. Run Playwright e2e suite:
   `pnpm --filter @codeplumb/explorer e2e`
   Confirm 0 tests failed.
4. Check tracked screenshots:
   Run `git status --short docs/milestones/screenshots/`.
   Playwright rewrites some tracked images there; revert any you did not intend to change.
5. Regenerate README media (only if a view's appearance changed or a new view was added):
   - PNGs: `pnpm build && pnpm readme:media`
   - Animated GIFs (only when needed): `pnpm build && pnpm readme:media --gif`
   - Verify only public fixture/mock assets under `docs/readme/` changed.
