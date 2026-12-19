### Gate

**Failed:** 2 blocking finding(s).

Policy from `0ad5cd7` (the base commit) · 0 existing (baseline) · 0 waived

#### Blocking

- `.codeplumb/rules.json:1` `codeplumb/approval`: `.codeplumb/ changed, but the base commit has no CODEOWNERS file, so approval cannot be established; add one with a line such as '/.codeplumb/ @<lead>'`
- `src/orders/invoice.ts:3` `codeplumb/boundary`: `CodePlumb: totalDue (src/orders/invoice.ts:3) in group 'Orders' (rule 'orders') uses formatPrice (src/catalog/price.ts:1) in group 'Catalog', which 'Orders' does not list.`

#### Approval

.codeplumb/ changed, but the base commit has no CODEOWNERS file, so approval cannot be established; add one with a line such as `/.codeplumb/ @<lead>`

