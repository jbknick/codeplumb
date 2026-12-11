## CodePlumb: 1 blocking, 1 warnings

Policy from `0ad5cd7` (the base commit).

### Blocking

- `src/orders/invoice.ts:3` `codeplumb/boundary`: `CodePlumb: totalDue (src/orders/invoice.ts:3) in group 'Orders' uses formatPrice (src/catalog/price.ts:1) in group 'Catalog', which 'Orders' does not list.`

### Warnings

- `.codeplumb/rules.json:1` `codeplumb/policy`: `rules changed: the gate used the rules of 0ad5cd71775b`
