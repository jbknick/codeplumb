<!-- codeplumb:pr-comment -->
## CodePlumb: what this pull request changes

**Risk: low (12/100)** · 1 file · 1 symbol change (1 modified) · `25f4ef4...adeba1e`
- `+2 1 direct callers`
- `+10 changed function in a file no test imports`

### Duplicates

1 group with code this pull request adds or changes · 2 functions · 8 duplicate lines

1. **near**, 2 functions, 16 lines: keep `packages/utils/src/slug.ts:2 slugify` **changed here**
   - `apps/web/src/lib/slug.ts:1 slugify` (near 1.00)

### Changed symbols (1)

| Change | Symbol | Where | Direct | Potential |
| --- | --- | --- | ---: | ---: |
| modified | `slugify` | `packages/utils/src/slug.ts:2` | 1 | 0 |

### Collisions with open changes (2)

- branch `feat/slug-docs` (yours) changes the same code: `slugify`. Land `feat/slug-docs` first (it was opened first).
- **#142** changes the same code: `slugify`. Land #142 first (it was opened first).

<sub>Landing order is advice for each pair.</sub>

### Consumers

<details>
<summary>`slugify`: 1 direct, 0 potential</summary>

Directly affected (1):

- `SLUG_VERSION (const, packages/utils/src/slug.ts:11) calls`

</details>

<sub>CodePlumb · duplicate tiers: exact and near · deterministic checks · updated for adeba1e</sub>
