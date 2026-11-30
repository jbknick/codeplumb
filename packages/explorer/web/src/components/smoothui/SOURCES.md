# UI kit sources

The explorer's chrome is built from copied source: nothing here is fetched at build time or at run time. Each file
below was added with `pnpm dlx shadcn@latest add @smoothui/<name>` (the shadcn CLI is not a dependency) and kept with
SmoothUI's MIT notice at the top (Copyright (c) 2024 Eduardo Calvo, https://github.com/educlopez/smoothui).

## SmoothUI components (this folder)

One row per copied file.

| Component                  | File                               | Registry URL                           | Copied     |
| -------------------------- | ---------------------------------- | -------------------------------------- | ---------- |
| tabs                       | `tabs/index.tsx`                   | https://smoothui.dev/r/tabs.json       | 2026-11-20 |
| tabs                       | `tabs/use-active-tab-indicator.ts` | https://smoothui.dev/r/tabs.json       | 2026-11-20 |
| breadcrumb                 | `breadcrumb/index.tsx`             | https://smoothui.dev/r/breadcrumb.json | 2026-11-20 |
| dialog                     | `dialog/index.tsx`                 | https://smoothui.dev/r/dialog.json     | 2026-11-20 |
| lib (breadcrumb's helpers) | `lib/animation.ts`                 | https://smoothui.dev/r/lib.json        | 2026-11-20 |
| lib (breadcrumb's helpers) | `lib/springs.ts`                   | https://smoothui.dev/r/lib.json        | 2026-11-20 |

Edits after copying: `dialog/index.tsx` uses a Hugeicons icon for its close button instead of the registry's default icon package (the
curation controls use its `Dialog`; the close button is switched off there and Cancel closes it). SmoothUI's `combobox`
is not used: it needs `cmdk` and `radix-ui`, which docs/SPEC.md section 2 does not list, so the `Saved view` and `Group`
comboboxes are the kit's `native-select` (role `combobox`). `breadcrumb/index.tsx` uses a Hugeicons icon instead of the registry's default icon package and lets an item set the
`aria-current` token of the last item (the explorer's breadcrumb marks it `location`). `lib/use-fluid-hover.ts`, which
`lib` also ships, is not copied: nothing uses it.

## shadcn primitives (`../ui/`, base-nova style on Base UI)

Used where SmoothUI has no component for the control (fallback order: SmoothUI, then a shadcn primitive on the same
style, then hand-written). Copied on 2026-11-20 (`collapsible`: 2026-11-22; SmoothUI has no disclosure; `tooltip`: 2026-11-30) from
https://ui.shadcn.com/r/styles/base-nova/<name>.json (`tooltip` is adapted, see below).

| Primitive       | Used for                                                        |
| --------------- | --------------------------------------------------------------- |
| `button`        | every chrome button, and the segments of the segmented controls |
| `badge`         | the stale marker, kind badges, the badge key                    |
| `checkbox`      | every filter checkbox (Base UI renders `role="checkbox"`)       |
| `input`         | the search box and the text fields                              |
| `native-select` | the two `<select>` menus (kept native so `selectOption` works)  |
| `collapsible`   | a hub's row in the review panel (Base UI's Collapsible)         |
| `tooltip`       | the own-collision tooltip (Base UI's Tooltip)                   |

`button` and `badge` call `class-variance-authority` in the registry; here they use plain lookup tables because that
package is not an approved dependency (docs/SPEC.md section 2). `tooltip` is adapted from the registry, not copied: `sideOffset` is 6 and the
popup is `px-2.5 py-1 font-medium`; the arrow keeps only the top and bottom side classes and the `kbd` handling is dropped;
and CSS transitions on Base UI's `data-starting-style` and `data-ending-style` replace the registry's `tw-animate-css`
classes (not an approved dependency either). The icon imports that came with the primitives are
Hugeicons (`@hugeicons/core-free-icons`).

## Hand-written, and why

- Range sliders (`<input type="range">`): the specs and component tests drive `role="slider"` with `fill`, which needs
  the native input; neither SmoothUI's `scrubber` nor Base UI's slider has one.
- `components/Segment.tsx`: a `role="radio"` button, so the segmented controls keep the ARIA radio roles the specs use.
- The function badges (`.badge-dup`, `.badge-misleading`, `.badge-undescribed`): their color pairs are checked for
  contrast and are not a kit component.
- The canvases' own overlays (`.gc-btn` zoom buttons, the Duplicates canvas's action buttons, the review rings' zoom
  buttons) live in canvas files, which this change does not edit.
