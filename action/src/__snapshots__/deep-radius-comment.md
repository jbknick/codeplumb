<!-- codeplumb:pr-comment -->
## CodePlumb: what this pull request changes

**Risk: low (12/100)** · 1 file · 1 symbol change (1 modified) · `main...feature`
- `+2 1 direct callers`
- `+10 changed function in a file no test imports`

### Duplicates

4 groups with code this pull request adds or changes · 8 functions · 28 duplicate lines

1. **exact**, 2 functions, 14 lines: keep `packages/app/src/feature0.ts:3 doThing0`
   - `packages/lib/src/old0.ts:3 doThing0` (exact 1.00)
2. **exact**, 2 functions, 14 lines: keep `packages/app/src/feature1.ts:3 doThing1`
   - `packages/lib/src/old1.ts:3 doThing1` (exact 1.00)
3. **exact**, 2 functions, 14 lines: keep `packages/app/src/feature2.ts:3 doThing2`
   - `packages/lib/src/old2.ts:3 doThing2` (exact 1.00)
4. **exact**, 2 functions, 14 lines: keep `packages/app/src/feature3.ts:3 doThing3`
   - `packages/lib/src/old3.ts:3 doThing3` (exact 1.00)

### Changed symbols (1)

| Change | Symbol | Where | Direct | Potential |
| --- | --- | --- | ---: | ---: |
| modified | `base` | `packages/core/src/base.ts:1` | 1 | 3 |

### Consumers

Reachable (4+ hops): 615

Hubs: `hub` (610), `shared` (240)

<details>
<summary><code>base</code>: 1 direct, 3 potential</summary>

Directly affected (1):

- `step1 (function, packages/core/src/step1.ts:3) calls`

Potentially affected (3):

- `hub (function, packages/core/src/hub.ts:3) calls via step1 (hop 3)`
- `step2 (function, packages/core/src/step2.ts:3) calls via step1 (hop 2)`
- `step3 (function, packages/core/src/step3.ts:3) calls via step1 (hop 3)`

</details>

<details>
<summary><code>packages/core/src/base.ts</code>: 1 direct, 3 potential</summary>

Directly affected (1):

- `step1.ts (file, packages/core/src/step1.ts) imports`

Potentially affected (3):

- `hub.ts (file, packages/core/src/hub.ts) imports via packages/core/src/step1.ts (hop 3)`
- `step2.ts (file, packages/core/src/step2.ts) imports via packages/core/src/step1.ts (hop 2)`
- `step3.ts (file, packages/core/src/step3.ts) imports via packages/core/src/step1.ts (hop 3)`

</details>

<sub>CodePlumb · duplicate tiers: exact and near · deterministic checks · updated for feature</sub>
