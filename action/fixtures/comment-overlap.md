<!-- codeplumb:pr-comment -->
## CodePlumb: what this pull request changes

**Risk: low (12/100)** · 6 files · 2 symbol changes (1 modified, 1 moved) · `50d2d2e...cb0bb09`
- `+2 1 direct callers`
- `+10 changed function in a file no test imports`

> **Structural radius only.** This repository has no committed `.codeplumb/recipe.json`, so the radius follows imports, calls and renders, and routes, endpoints and tables are not linked. A recipe lets this comment show what developers see locally.

### Duplicates

1 group with code this pull request adds or changes · 2 functions · 8 duplicate lines

1. **near**, 2 functions, 16 lines: keep `packages/utils/src/slug.ts:2 slugify` **changed here**
   - `apps/web/src/lib/slug.ts:1 slugify` (near 1.00)

### Changed symbols (2)

| Change | Symbol | Where | Direct | Potential |
| --- | --- | --- | ---: | ---: |
| moved | `Card` | `packages/ui/src/panel.tsx:1` | 0 | 0 |
| modified | `slugify` | `packages/utils/src/slug.ts:2` | 1 | 0 |

### Overlap with open pull requests (4)

- #412 changes `packages/utils/src/slug.ts`, which this pull request also changes
- #418 changes `packages/utils/src/date.ts`, `packages/utils/src/index.ts`, `packages/utils/src/slug.ts` and 1 more file that this pull request also changes
- #421 changes `packages/ui/src/card.tsx`, which this pull request also changes
- #423 changes `packages/ui/src/button.tsx`, which this pull request also changes

<sub>File-level overlap between open pull requests. CodePlumb Team also warns before a pull request opens, finds code that depends on what another change touches, and gives a landing order: [codeplumb.dev/team/](https://codeplumb.dev/team/?utm_source=github&utm_medium=product&utm_campaign=pr-comment)</sub>

### Consumers

<details>
<summary><code>slugify</code>: 1 direct, 0 potential</summary>

Directly affected (1):

- `SLUG_VERSION (const, packages/utils/src/slug.ts:11) calls`

</details>

<details>
<summary><code>packages/ui/src/button.tsx</code>: 3 direct, 0 potential</summary>

Directly affected (3):

- `index.ts (file, packages/ui/src/index.ts) imports`
- `index.tsx (file, apps/web/src/routes/index.tsx) imports; crosses app`
- `profile.tsx (file, apps/web/src/routes/settings/profile.tsx) imports; crosses app`

</details>

<details>
<summary><code>packages/utils/src/date.ts</code>: 1 direct, 1 potential</summary>

Directly affected (1):

- `index.ts (file, packages/utils/src/index.ts) imports`

Potentially affected (1):

- `posts.$postId.tsx (file, apps/web/src/routes/posts.$postId.tsx) imports via packages/utils/src/index.ts (hop 2); crosses app`

</details>

<details>
<summary><code>packages/utils/src/index.ts</code>: 1 direct, 0 potential</summary>

Directly affected (1):

- `posts.$postId.tsx (file, apps/web/src/routes/posts.$postId.tsx) imports; crosses app`

</details>

<details>
<summary><code>packages/utils/src/time.ts</code>: 1 direct, 1 potential</summary>

Directly affected (1):

- `index.ts (file, packages/utils/src/index.ts) imports`

Potentially affected (1):

- `posts.$postId.tsx (file, apps/web/src/routes/posts.$postId.tsx) imports via packages/utils/src/index.ts (hop 2); crosses app`

</details>

<sub>CodePlumb · duplicate tiers: exact and near · deterministic checks · updated for cb0bb09</sub>
