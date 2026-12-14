### Gate

**Failed:** 1 blocking finding(s).

Policy from `0ad5cd7` (the base commit) · 0 existing (baseline) · 0 waived

#### Blocking

- `src/orders/invoice.ts:3` `codeplumb/boundary`: `CodePlumb: totalDue (src/orders/invoice.ts:3) in group 'Orders' (rule 'orders') uses formatPrice (src/catalog/price.ts:1) in group 'Catalog', which 'Orders' does not list.`

#### Approval

no code owner for `.codeplumb/rules.json` in the base CODEOWNERS; add a line such as `/.codeplumb/ @<lead>`

