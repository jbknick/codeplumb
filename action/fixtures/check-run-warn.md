## CodePlumb: 0 blocking, 2 warnings

Policy from `fda5e6b` (the base commit).

### Warnings

- `.codeplumb/rules.json:1` `codeplumb/policy`: `rules changed: the gate used the rules of fda5e6b2b6e7`
- `src/orders/invoice.ts:3` `codeplumb/boundary`: `CodePlumb: totalDue (src/orders/invoice.ts:3) in group 'Orders' uses formatPrice (src/catalog/price.ts:1) in group 'Catalog', which 'Orders' does not list.`
