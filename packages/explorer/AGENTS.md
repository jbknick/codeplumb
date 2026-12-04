# Explorer rules (`packages/explorer`)

Read `packages/explorer/web/README.md` for full architecture, route, and canvas details.

## Invariants

- UI kit: Use SmoothUI (`web/src/components/smoothui/`), shadcn/Base UI (`web/src/components/ui/`), and Hugeicons (`@hugeicons/react` + `@hugeicons/core-free-icons`) only. Tailwind CSS 4 loads theme scale and utilities without preflight. Respect `prefers-reduced-motion: reduce`.
- Mock/server parity: `web/mock/` mirrors `server/api.ts` and `server/views/*`. When changing view shapes, filters, or endpoints, update both together.
- Deterministic layouts and canvas performance: Never use `Math.random` in layouts. Never add a sigma `nodeReducer` or `edgeReducer` (sigma re-evaluates every node/edge on camera start/stop).
- Security: Descriptions, signatures, group names, and source code are untrusted data. Render as React text nodes only; never use `dangerouslySetInnerHTML`.
- Verification: `pnpm check` does not run Playwright e2e tests. Any change touching `packages/explorer` or mock data must run:

  ```sh
  pnpm build && pnpm --filter @codeplumb/explorer e2e
  ```

  Confirm 0 failed and revert any unintended tracked screenshot diffs under `docs/milestones/screenshots/`.
