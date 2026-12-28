<!-- codeplumb:pr-comment -->
## CodePlumb: what this pull request changes

**Risk: medium (42/100)** · 1 file · 1 symbol change (1 modified) · `724fac1...adf8875`
- `+30 signature changed on an exported symbol`
- `+2 1 direct callers`
- `+10 changed function in a file no test imports`

> **Structural radius only.** This repository has no committed `.codeplumb/recipe.json`, so the radius follows imports, calls and renders, and routes, endpoints and tables are not linked. A recipe lets this comment show what developers see locally.

### Duplicates

No duplicates in the code this pull request adds or changes.

### Changed symbols (1)

| Change | Symbol | Where | Direct | Potential |
| --- | --- | --- | ---: | ---: |
| modified (signature) | `totalDue` | `src/orders/invoice.ts:3` | 1 | 0 |

### Team boundaries (1)

Boundary check: failed (1 crossing)

- `Orders` → `Catalog`: `totalDue` uses `formatPrice` (1 edge in total)

### Consumers

<details>
<summary><code>totalDue</code>: 1 direct, 0 potential</summary>

Directly affected (1):

- `cartTotal (function, src/catalog/cart.ts:3) calls`

</details>

<details>
<summary><code>src/orders/invoice.ts</code>: 1 direct, 0 potential</summary>

Directly affected (1):

- `cart.ts (file, src/catalog/cart.ts) imports`

</details>

<sub>CodePlumb · duplicate tiers: exact and near · deterministic checks · updated for adf8875</sub>
