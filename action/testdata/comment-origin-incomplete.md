<!-- codeplumb:pr-comment -->
## CodePlumb: what this pull request changes

**Risk: low (0/100)** · 1 file · 2 symbol changes (2 added) · `a521528...32416af`

> **Structural radius only.** This repository has no committed `.codeplumb/recipe.json`, so the radius follows imports, calls and renders, and routes, endpoints and tables are not linked. A recipe lets this comment show what developers see locally.

### Duplicates

1 group with code this pull request adds or changes · 3 functions · 16 duplicate lines

1. **exact**, 3 functions, 24 lines: keep `packages/ui/src/slug-copy.ts:2 slugify` **added here**
   - `apps/web/src/lib/slug.ts:1 slugify` (exact 1.00)
   - `packages/utils/src/slug.ts:2 slugify` (exact 1.00)

### Changed symbols (2)

| Change | Symbol | Where | Direct | Potential |
| --- | --- | --- | ---: | ---: |
| added | `SLUG_VERSION` | `packages/ui/src/slug-copy.ts:11` | 0 | 0 |
| added | `slugify` | `packages/ui/src/slug-copy.ts:2` | 1 | 0 |

### Consumers

<details>
<summary><code>slugify</code>: 1 direct, 0 potential</summary>

Directly affected (1):

- `SLUG_VERSION (const, packages/ui/src/slug-copy.ts:11) calls`

</details>

<details>
<summary>Possible causes of this bug</summary>

This looks like a fix (title). These earlier changes may have introduced the bug. They are leads to check, not verdicts.

1. #40 Add the slug cache (merged 2026-03-04): last wrote 75% of the fixed lines; edited the fixed function
2. #38 Rename the slug helpers (merged 2026-02-20): last wrote 25% of the fixed lines; edited code `normalize` calls
3. #35 Speed up the router (merged 2026-03-04): edited code `route` depends on (2 steps away)
4. #31 Move the helpers (merged 2026-03-04): edited a file the fix changed
5. commit 5555555 Tidy the imports (merged 2026-03-04): edited code `load` depends on (3 steps away)

Note: 3 history lookups were skipped (time limit or a git error); the list may be incomplete.

</details>

<sub>CodePlumb 0.1.0 · duplicate tiers: exact and near · deterministic checks · updated for 32416af</sub>
