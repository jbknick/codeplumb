# Explorer Liquid Glass Shell Plan

Status: ready for implementation on branch `codeplumb/explorer-glass-shell`.

## Goal

Replace the CodePlumb Explorer chrome (clipped horizontal top tab bar, permanent left filter column, full-width bottom status bar, and scattered canvas HUD overlays) with a floating **iOS Liquid Glass** app shell in light and dark themes with a **CodePlumb Plum** accent.

All inner viewports and renderers (`TreemapCanvas`, `GraphCanvas`, `BowtieCanvas`, `FlowCanvas`, 3D map, `DuplicatesCanvas`, `ReviewCanvas`, `ListCanvas`) keep their existing drawing logic and data contracts. Only the surrounding shell, menus, filters, navigation, and chrome tokens change.

## Constraints (from `AGENTS.md`, `packages/explorer/AGENTS.md`, and `docs/SPEC.md`)

- **No new npm dependencies:** Use only the approved Explorer UI kit (`tailwindcss` v4 without preflight, `motion`, `clsx`, `tailwind-merge`, `@base-ui/react`, `@hugeicons/react` + `@hugeicons/core-free-icons`, and local components under `web/src/components/ui/` and `web/src/components/smoothui/`).
- **Icons:** Hugeicons (`HugeiconsIcon`) only, `14px`–`16px` grid, consistent stroke weight.
- **No external fonts or network calls:** System UI sans (`-apple-system, 'SF Pro Text', 'Helvetica Neue', sans-serif`) and system monospace (`'SF Mono', 'JetBrains Mono', ui-monospace, Menlo, monospace`) with `font-variant-numeric: tabular-nums` on SHAs, counts, and shortcuts.
- **CSP clean:** Zero inline scripts, zero `eval`, zero external URLs.
- **Untrusted data invariant:** Repo names, node labels, descriptions, overviews, saved-view names, and team/group names render as React text nodes only (never `dangerouslySetInnerHTML`).
- **Accessibility & motion/transparency preferences:**
  - Honor `prefers-reduced-motion: reduce` (no animations; deterministic screenshots for e2e and `pnpm readme:media`).
  - Honor `prefers-reduced-transparency: reduce` (opaque fallback surface with crisp hairline border instead of `backdrop-filter`).
  - Maintain contrast pairs (at least 4.5:1 for text, 3:1 for controls/marks) in both light and dark themes, even when bright graph nodes pass beneath dark glass.

---

## Design System & Token Contract

Define one shared token set in `packages/explorer/web/src/styles.css` (and map shadcn variables `--background`, `--primary`, `--muted-foreground`, `--border`, `--ring` onto them). Both light and dark themes use the exact same token names.

### Layout & Concentric Radius Scale (`4px` base)

Every inner corner radius equals `outer radius - padding` so controls nest cleanly inside their parent glass surface:

| Token            | Value   | Usage                                                                                          |
| :--------------- | :------ | :--------------------------------------------------------------------------------------------- |
| `--shell-edge`   | `16px`  | Inset of all floating surfaces from the viewport edge                                          |
| `--shell-gap`    | `12px`  | Gap between the floating side nav and bottom-left bar (and between stacked floating sheets)    |
| `--shell-pad`    | `4px`   | Inner padding of all `40px` floating bars                                                      |
| `--shell-bar-h`  | `40px`  | Height of Top-Right, Bottom-Left, and Bottom-Right floating bars                               |
| `--shell-cell-h` | `32px`  | Height of bar cells and side-nav rows                                                          |
| `--shell-nav-w`  | `240px` | Width of the expanded floating side nav                                                        |
| `--r-panel`      | `24px`  | Corner radius of multi-section floating panels (`SideNav`, `Filters` sheet, `Inspector` sheet) |
| `--r-bar`        | `20px`  | Corner radius of single-row `40px` floating bars                                               |
| `--r-cell`       | `16px`  | Corner radius of `32px` cells, nav rows, and segmented thumbs (`20 - 4`)                       |

### Color & Glass Tokens (Light & Dark)

| Token                         | Light (`:root`)                                                                                                                        | Dark (`prefers-color-scheme: dark`)                                                                                                       |
| :---------------------------- | :------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------- |
| `--bg` (canvas)               | `#F1EEED`                                                                                                                              | `#111015`                                                                                                                                 |
| `--grid-line`                 | `rgba(60, 30, 48, 0.05)`                                                                                                               | `rgba(255, 240, 250, 0.045)`                                                                                                              |
| `--ink`                       | `#1C1519`                                                                                                                              | `#F4EFF3`                                                                                                                                 |
| `--ink-2`                     | `#5B4E57`                                                                                                                              | `#BFB2BC`                                                                                                                                 |
| `--ink-3`                     | `#8C7F88`                                                                                                                              | `#8E828B`                                                                                                                                 |
| `--divider`                   | `rgba(60, 30, 48, 0.10)`                                                                                                               | `rgba(255, 240, 250, 0.10)`                                                                                                               |
| `--accent` (Plum)             | `#7A2E5C`                                                                                                                              | `#D98DBA`                                                                                                                                 |
| `--sel-ink`                   | `#6B2750`                                                                                                                              | `#F3C4DF`                                                                                                                                 |
| `--plum-tint`                 | `rgba(122, 46, 92, 0.11)`                                                                                                              | `rgba(217, 141, 186, 0.16)`                                                                                                               |
| `--plum-line`                 | `rgba(122, 46, 92, 0.24)`                                                                                                              | `rgba(217, 141, 186, 0.32)`                                                                                                               |
| `--g-tint`                    | `linear-gradient(180deg, rgba(255,255,255,0.66) 0%, rgba(250,246,248,0.58) 100%)`                                                      | `linear-gradient(180deg, rgba(40,34,44,0.76) 0%, rgba(22,19,26,0.74) 100%)`                                                               |
| `--g-rim`                     | `linear-gradient(150deg, rgba(255,255,255,1) 0%, rgba(255,255,255,0.40) 28%, rgba(255,255,255,0.10) 58%, rgba(255,255,255,0.65) 100%)` | `linear-gradient(150deg, rgba(255,255,255,0.46) 0%, rgba(255,255,255,0.12) 28%, rgba(255,255,255,0.04) 58%, rgba(255,255,255,0.20) 100%)` |
| `--g-shadow`                  | `0 0 0 0.5px rgba(40,20,32,0.16), 0 10px 30px rgba(40,20,32,0.11), 0 2px 6px rgba(40,20,32,0.06)`                                      | `0 0 0 0.5px rgba(0,0,0,0.60), 0 14px 34px rgba(0,0,0,0.50), 0 2px 8px rgba(0,0,0,0.34)`                                                  |
| `--thumb` (Selected)          | `rgba(255, 255, 255, 0.86)`                                                                                                            | `rgba(255, 255, 255, 0.13)`                                                                                                               |
| `--well` (Input)              | `rgba(60, 30, 48, 0.055)`                                                                                                              | `rgba(0, 0, 0, 0.28)`                                                                                                                     |
| `--fill` (Quiet tags/buttons) | `rgba(60, 30, 48, 0.06)`                                                                                                               | `rgba(255, 255, 255, 0.09)`                                                                                                               |

### One Glass Material & Two Interactive States

1. **Shared Glass Surface (`GlassSurface.tsx`):**
   - Uses `backdrop-filter: blur(18px) saturate(180%)` over the live canvas, plus a `::before` `1px` masked gradient rim (`--g-rim`), `--g-tint`, and `--g-shadow`.
   - Under `@media (prefers-reduced-transparency: reduce)`, replaces `backdrop-filter` with an opaque surface (`#FAF8F9` light / `#1C1921` dark) and `1px solid var(--divider)`.
2. **State Semantics (strictly two active styles):**
   - **Selected** (active view in side nav, active `Graph`/`List` segment): raised `--thumb` surface + `--thumb-shadow` + `--sel-ink` plum text.
   - **Applied** (filters currently active): `--plum-tint` fill + `1px` `--plum-line` inset hairline + `--sel-ink` text.
   - **Text inputs** (`SearchBox`): recessed `--well` fill + `--well-shadow`.
   - **No text shadows** on dark glass; rely on `--g-tint` density (`0.74–0.76`) for legibility over bright nodes.

---

## Shell Architecture & Component Mapping

```
+-----------------------------------------------------------------------------+
| [ SideNav (240px, 24px r) ]         [TeamViewBar]   [ CommandBar (40px) ]   |
|  • Plum dot + CodePlumb + [Collapse]                 Search ⌘K | Refresh |  |
|  • repo-name · a1b2c3d                               Filters (Folders · 11) |
|  • Scope: Whole repo                                 +-------------------+  |
|  ─────────────────────────                           | Filters Sheet     |  |
|  Structure                                           | (on demand, 24px) |  |
|   [Project map          1]                           +-------------------+  |
|    3D map               2                                                   |
|    Feature slices       3                            +-------------------+  |
|    Pages                4                            | Inspector Sheet   |  |
|  Inspection                                          | (when node sel)   |  |
|    Function ego graph   5                            +-------------------+  |
|    Duplicates           6                                                   |
|    Review               7                                                   |
|  Data flow                                                                  |
|    Endpoints            8                                                   |
|    Page → API           9                                                   |
|    API → tables         0                                                   |
|    Table usage                                                              |
|  ─────────────────────────                                                  |
|  Saved views          Save                                                  |
|    Core boundaries   Team                                                   |
|    API blast radius Local                                                   |
|  ─────────────────────────                                                  |
|  Index                                                                      |
|    11 workspaces · 864 files                                                |
|    3,769 symbols · 4,144 edges                                              |
|                                                                             |
| [ ViewportBar (40px) ]                               [ CameraBar (40px) ]   |
|  [Graph] List | Key ▾ | 47 nodes · 562 edges          − + | Fit | Re-layout |
+-----------------------------------------------------------------------------+
```

### Component-by-Component Plan

1. **Full-Bleed App Container (`App.tsx`, `styles.css`):**
   - Replace the CSS grid (`56px / 1fr / 32px`) with a `100vw × 100vh` relative shell where `<main className="center">` fills the entire viewport behind the floating glass surfaces.
   - Add a `.center--padded` modifier for non-panning document/list views (`DuplicatesCanvas`, `ListCanvas`, `FocusPrompt`, error/empty states) so their content automatically respects safe-area insets (`left: sideNavOpen ? 272px : 16px`, `top: 72px`, `bottom: 72px`, `right: 16px` or `372px` when Inspector is open).
   - Update `egoMaxRows(innerHeight)` in `App.tsx` to reflect the larger vertical canvas room (floating `40px` bars instead of `56px + 32px` solid bars).

2. **Floating Side Navigation (`components/SideNav.tsx`, replaces `TabStrip` + `SavedViews` + `StatusBar` index totals):**
   - Renders as `<nav aria-label="Views">` inside `<GlassSurface variant="panel" className="side-nav">`.
   - **View grouping:** Group `meta.views` into _Structure_ (`project-map`, `map-3d`, `slices`, `pages`), _Inspection_ (`ego`, `duplicates`, `review`), and _Data flow_ (`endpoints`, `page-api`, `api-tables`, `feature-path`, `table-usage`), plus a _Debug_ item when `?debug=1` or active. Any unknown future view id falls into _Other_ so server additions never disappear.
   - **Accessibility & tests:** Keep `role="tablist"` (`aria-orientation="vertical"`) and `role="tab"` with `aria-selected`, `aria-disabled`, and `title` for disabled reasons so existing keyboard navigation and e2e `getByRole("tab", { name })` selectors continue to work.
   - **Keyboard shortcuts:** `1–9, 0` switch enabled views when focus is not in an input/textarea/select.
   - **Collapsible:** Round `28px` sidebar toggle button collapses `SideNav` into a compact `40px` floating top-left glass bar (`CodePlumb` + expand button + active view title).
   - **Saved views footer:** Integrates `SavedViews` + `TeamViewsMenu` inline (`Save` action, personal + team views with `Team`/`Local` sans tags, and `Reset curation…` when curated).
   - **Index footer:** Displays workspace, file, symbol, and edge counts (plus `backlog` / `workingFiles` when present).

3. **Floating Top-Right Command Bar (`components/CommandBar.tsx`):**
   - `<GlassSurface variant="bar" className="bar-tr">` containing:
     - `SearchBox` (`role="combobox"`, `aria-label="Search symbols"`, recessed `.well` styling, `⌘K` shortcut).
     - `RefreshButton` (reuses `refreshStore`; turns plum/primary when `stale > 0` with stale file count tooltip).
     - `Filters` toggle button (`aria-expanded`, `aria-controls="filters-sheet"`, `.is-applied` plum tint when filters are active, compact summary e.g. `Folders · 11/11`).

4. **Floating Filters Sheet (`components/LeftPanel.tsx` refactored to `FilterSheet.tsx`):**
   - Renders `<aside id="filters-sheet" aria-label="Filters">` inside `<GlassSurface variant="panel">` anchored below the Top-Right bar (`top: 68px, right: 16px`, max-height `calc(100vh - 140px)`, scrollable).
   - Hosts the exact existing `getFilterPanel(viewId)` component, `CurationPanel` (except `map-3d`), and kind legend with zero changes to view filter logic or `role="checkbox"` contracts.
   - Closes on `Esc` (unless an input is focused) or via the `Filters` button; supports optional pin/open state persisted in `store.tsx` (`filtersOpen`, replacing `leftOpen`).
   - When both `Filters` and `Inspector` are open, opening `Inspector` (selecting a node) automatically collapses `Filters` on viewports `< 1400px` (or stacks beside it on wide viewports) so they never overlap.

5. **Floating Bottom-Left Viewport Bar (`components/ViewportBar.tsx`):**
   - `<GlassSurface variant="bar" className="bar-bl">` containing:
     - `Graph | List` segmented control (`fieldset[aria-label="Renderer"]`, moved out of `CanvasHost.tsx` into shared shell context so it renders cleanly inside the glass bar when the active view supports graph/list switching).
     - `Key ▾` trigger opening the active view's legend (`MapKey`, `BadgeKey`, `ReviewLegend`) upward in a floating glass popover.
     - Live shown counts (`{shownNodes} nodes · {shownEdges} edges`), plus inline `loading`, `error`, and `StaleMarker` (`data-testid="stale-marker"`).

6. **Floating Bottom-Right Camera Bar (`components/CameraBar.tsx`):**
   - `<GlassSurface variant="bar" className="bar-br">` containing `−`, `+`, divider, `Fit`, `Re-layout` (Hugeicons + labels).
   - Introduce a lightweight `CanvasControlsContext` (`web/src/canvasControls.tsx`) so `TreemapCanvas`, `GraphCanvas`, `BowtieCanvas`, `FlowCanvas`, and `3D` register their `zoomIn`, `zoomOut`, `fit`, `relayout`, `legend`, and `mode` (`graph | list`) handlers, removing duplicate floating HUD divs from inside individual canvases.

7. **Floating Inspector & Team View Bar:**
   - Restyle `Inspector.tsx` (`aside[aria-label="Inspector"]`) as a floating right-hand `GlassSurface` (`width: 340px`, `top: 68px`, `right: 16px`, `bottom: 68px`, `24px` radius).
   - Restyle `TeamViewBar.tsx` as a compact `40px` top-center floating glass bar between `SideNav` and `CommandBar` when a read-only team view is open.

---

## Phased Implementation

### Phase 1 — Tokens & Glass Primitives

- Add the v2 light/dark tokens, layout variables, `.glass` / `.panel` / `.bar` / `.cell` / `.is-selected` / `.is-applied` / `.well` rules, and `@media (prefers-reduced-transparency: reduce)` fallback to `packages/explorer/web/src/styles.css`.
- Create `packages/explorer/web/src/components/GlassSurface.tsx`.
- Update shadcn variable mappings in `styles.css` so all Base UI / SmoothUI primitives inherit the Plum accent and ink hierarchy automatically.

### Phase 2 — Floating Shell Chrome & Canvas Controls Bridge

- Add `packages/explorer/web/src/canvasControls.tsx` (context for `mode`, `setMode`, `canGraph`, camera actions, and legend node).
- Build `SideNav.tsx`, `CommandBar.tsx`, `ViewportBar.tsx`, and `CameraBar.tsx` using Hugeicons and existing store/API hooks.
- Wire `App.tsx`, `CanvasHost.tsx`, `TreemapCanvas.tsx`, `GraphCanvas.tsx`, `BowtieCanvas.tsx`, `FlowCanvas.tsx`, and `canvas3d` to `CanvasControlsContext`, removing old duplicate canvas HUD buttons and `TopBar.tsx` / `StatusBar.tsx` (or keeping clean re-exports for `RefreshButton` / `StaleMarker`).

### Phase 3 — Floating Filters Sheet, Inspector, TeamViewBar & Non-Panning Views

- Refactor `LeftPanel.tsx` into the floating right-anchored glass `Filters` sheet (`aria-label="Filters"`).
- Restyle `Inspector.tsx` and `TeamViewBar.tsx` with `GlassSurface`.
- Apply safe-area insets to `DuplicatesCanvas`, `ListCanvas`, `EgoPrompt`, `FlowFocusPrompt`, and error/loading states so no content is obscured by floating chrome.
- Ensure `SearchBox` dropdown, `Key` popover, and `SavedViews` dialogs render above glass surfaces with matching `24px`/`16px` radii and clean keyboard focus management.

### Phase 4 — Spec & Tests

- Update `docs/SPEC.md` (Explorer UI kit `#252` paragraph) to document the floating glass shell, Plum accent tokens, vertical grouped view tabs, floating Filters/Inspector sheets, and `prefers-reduced-transparency: reduce` fallback.
- Update unit tests (`App.test.tsx`, `CanvasHost.test.tsx`, `Curation.test.tsx`, `teamViews.test.tsx`, etc.) and Playwright e2e specs (`web/e2e/ui-kit.spec.ts`, `smoke.spec.ts`, `map2d.spec.ts`, `map3d.spec.ts`, `overlay.spec.ts`, `team-views.spec.ts`, `refresh.spec.ts`, `review.spec.ts`, `duplicates.spec.ts`, `ego.spec.ts`, `crossStack.spec.ts`) for any changed landmark/open-by-default assumptions (e.g. clicking `Filters` before interacting with filter checkboxes if Filters defaults closed on map views, or deciding whether Filters defaults open on `review`/`duplicates`/`ego`).
- Add a dedicated light + dark + `prefers-reduced-transparency` check in `web/e2e/ui-kit.spec.ts`.

### Phase 5 — Verification & Media

- Run all verification commands below.
- Revert any unintended tracked diffs under `docs/milestones/screenshots/`.
- Regenerate README screenshots (`pnpm build && pnpm readme:media`) and inspect `docs/readme/*.png` visually to confirm crisp light-mode rendering and zero layout overlap.

---

## Verification Checklist

1. **Lint & Format:**

   ```sh
   pnpm exec biome check <changed files>
   ```
2. **TypeScript Build:**

   ```sh
   pnpm exec tsc -b
   ```
3. **Unit Tests (explorer):**

   ```sh
   pnpm --filter @codeplumb/explorer test
   ```
4. **Full Build & Playwright E2E (0 failed):**

   ```sh
   pnpm build && pnpm --filter @codeplumb/explorer e2e
   ```
5. **Visual & Contract Checks:**
   - Light & dark modes in Playwright (`ui-kit.spec.ts`) with 0 console errors and 0 CSP violations.
   - `prefers-reduced-motion: reduce` produces deterministic renders.
   - `prefers-reduced-transparency: reduce` renders opaque fallback surfaces cleanly.
   - `git status` shows no unintended diffs in `docs/milestones/screenshots/` and no private data.
   - Regenerate and visually inspect `docs/readme/*.png` via `pnpm build && pnpm readme:media`.
