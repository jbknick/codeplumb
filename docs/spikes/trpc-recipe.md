**Verdict: YES on the spec's bar, with a caveat.** On the fixture, an `rpc` form of `endpoint`, `mount` and `request` would record every procedure (5 of 5) and every call (5 of 5) by rules alone, and the work splits into four issues plus one small docs issue, each buildable on its own. The caveat: the "under the proposal" numbers are estimates, because the proposal is not built; the fixture as first written was easier than real code (see "How the fixture differs from real code"); and the split-pro coverage, about 58 of 61 procedures, is estimated by hand and was not run.

# Spike: can recipe rules record tRPC procedures and client calls?

Issue #455, part of #448. Question: can recipe rules record tRPC procedures as endpoints and tRPC client calls as requests, without a new adapter? Bar from the issue: every procedure and call of the fixture is recorded by rules alone under the proposal, and the schema change is listed as issues small enough to build one at a time. No product code changes in this branch.

How numbers are marked: **measured** means a command in "Repeat the run" printed it; **estimated** means it follows from reading the code or from the measured output, with the reason given.

## Setup

- Base: `origin/main` at `05e9d452` (the `request` emit, `leading-base`, mount prefixes through re-exports and factory returns are all in it).
- Fixture: `fixtures/trpc-spike/` (source files only, a scratch folder for this spike; not installed, not run). Two nested routers (`posts`, `users`) under one root (`appRouter`), plus one procedure on the root:
  - procedures (5): `posts.list` (query), `posts.create` (mutation), `users.byId` (query), `users.rename` (mutation), `health` (query, on the root);
  - client (`client/api.ts`): 5 calls on one `createTRPCClient` instance, one per procedure (3 `.query(...)`, 2 `.mutate(...)`).
- Fixture folders are not picked up by any test glob or lock check: `FixtureName` in `packages/core/test/helpers/fixture.ts` is a closed list, tests name their fixture folders, the `include` list in `vitest.config.ts` names no `fixtures/` path, and `biome.json` ignores `**/fixtures`. Adding the folders broke nothing.
- Second fixture, `fixtures/trpc-spike-vars/` (source only): the same shape, but `users.ts` holds its procedures in a variable (`export const usersMethods = { ... }; export const usersRouter = router(usersMethods)`), and the client is a hook-form file, `client/hooks.tsx` (`createTRPCReact`, `api.posts.list.useQuery(...)`, `api.users.rename.useMutation(...)`; 3 `useQuery` and 2 `useMutation` calls).
- Recipes that were tried are in `fixtures/trpc-spike/recipes/` (`attempt1` to `attempt6`); `attempt6` runs on the second fixture. The runner is `docs/spikes/trpc-recipe/run.mts` (its second argument is the fixture folder).
- The runner copies the fixture into a throwaway git repo, commits the recipe as `.codeplumb/recipe.json`, and runs `checkRecipeText`, `recipeGraph` (the nodes and request sites a recipe makes) and a full `indexRepo` with the recipe adapter and the client matcher (`clients.ts`, `makeFinish`), then prints nodes, request sites, gaps and linked calls. The recipe has no lock file in this run, so its rules apply as unreviewed; that does not affect what they match.

## Counts

### Fixture

|                                                                                      | Procedures (5)                                                                                      | Client calls (5)                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recorded today, vanilla client (measured, `attempt3`)                                | 5 nodes, nested correctly, **0 with a readable name** (`QUERY /{posts}/{list}`)                     | The `.query` rule finds 3 request sites (lines 9, 11, 13), 0 readable, 0 linked; they end as one `GET <dynamic>` gap (`dynamic_url`). The 2 `.mutate` calls are not covered by this rule                                     |
| Recorded today, vanilla client, query and mutate rules (measured, `attempt4`)        | same 5 nodes                                                                                        | 6 request sites: the 5 calls (unreadable, `path is not text`) plus 1 literal-path variant on line 9 (readable `/posts/list`). The 5 calls end as `dynamic_url` gaps (`QUERY` 9, 11; `MUTATION` 10, 12; `QUERY` 13), 0 linked |
| Recorded today, hook client and a procedure map in a variable (measured, `attempt6`) | 5 nodes, nested correctly (3 written inside `router(...)`, 2 from `usersMethods`), 0 readable names | 5 request sites (`hooks.tsx` lines 7 to 11: 3 `useQuery`, 2 `useMutation`), 0 readable, 0 linked; they end as `dynamic_url` gaps (`GET` 7, 8, 9; `POST` 10, 11)                                                              |
| Under the proposal (estimated)                                                       | 5 nodes `rpc posts.list`, `rpc posts.create`, `rpc users.byId`, `rpc users.rename`, `rpc health`    | 5 request sites, 5 linked to those nodes (for hooks, one rule per hook name)                                                                                                                                                 |

Why the estimate holds: in the measured runs the rules already match 5 of 5 procedure pairs and 5 of 5 call sites, and the engine already resolves the router nesting through the re-exports (`appRouter` to `postsRouter` in another file) and through a variable-held map (`attempt6`). Only the name is missing. The proposal adds the name; it does not change what is matched.

### How the fixture differs from real code

The first fixture was easier than real tRPC code: the procedure keys are written directly inside `router(...)`, and the client is the vanilla `createTRPCClient` with `.query(...)` and `.mutate(...)`. Real code, as in split-pro (below), mostly holds the procedures in a variable (`userMethods = { ... }` then `createTRPCRouter(userMethods)`) and calls through hooks on a `createTRPCNext` or `createTRPCReact` object. The second fixture, `fixtures/trpc-spike-vars/`, adds both shapes: a variable-held map (`users.ts`) and a hook-form client (`client/hooks.tsx`). What that changes: the map needs three more rules (below), which work with the existing engine; the hook calls are found by one rule per hook name, with the same missing name; and the receiver declaration check must accept `createTRPCNext` and `createTRPCReact` as well as `createTRPCClient`. It does not change the verdict.

### Public repository: `oss-apps/split-pro` (MIT), commit `0c3acca77e33f6f2a7e3210c8663c072bf4bcc67`

A tRPC app on Next.js (`createTRPCNext`), 350 TypeScript files. Counted by hand (grep plus reading); its code was not installed or run, and the engine was not run on it. So the right-hand columns are **estimated by hand**: what each rule form would match, judged from the measured fixture behavior.

| What                                                                                            | Counted by hand                          | Covered by issues 1 to 4 with the variable-map and anchored-mount rule forms (estimated) |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| Procedure definitions (a key with a `.query(` or `.mutation(` chain)                            | 61                                       | about 58 (the 3 `...commentProcedures` spread names stay missed)                         |
| Names the app router serves (`appRouter`: `group`, `user`, `bankTransactions`, `expense`)       | 61                                       | about 58                                                                                 |
| Names the public API router serves (`apiRouter`, built from references to the same definitions) | 13                                       | 0                                                                                        |
| Client request calls (`api.<a>.<b>.useQuery`, `useMutation`, `useInfiniteQuery`)                | 84 (38 + 43 + 3; 60 distinct procedures) | 84 (needs 3 hook rules, same form)                                                       |
| Client request call through another root (`utils.client.<a>.<b>.query(...)`)                    | 1                                        | 0                                                                                        |
| Cache helper calls (`utils.<a>.<b>.invalidate()`, `refetch()`)                                  | 13                                       | not requests, skipped on purpose (as the oRPC rule does)                                 |

The 58 is estimated by hand: 4 procedures written directly inside the router call (`bankTransactions.ts`) plus 54 held in variable maps (expense 15, group 15, user 24), which `attempt6` shows existing rules can nest on the second fixture (5 of 5 there). Before issues 1 to 4 there is no readable name, so the figure is for the proposal as a whole. A rule that follows the spread (`...commentProcedures`) is untested.

The 61 definitions by file: `routers/bankTransactions.ts` 4, `routers/expense.ts` 15, `routers/group.ts` 15, `routers/user.ts` 24, `services/commentService.ts` 3. Two more procedures are standalone constants that only `apiRouter` mounts (`getOwnExpensesApiProcedure` in `user.ts`, `addOrEditExpenseApiProcedure` in `expense.ts`); they are not in the 61 and not counted as app names. Test callers (`appRouter.createCaller(...)` in `src/tests`, 2 sites) are server-side direct calls, not requests, and are left out.

#### What the proposal misses

1. **A spread into the map (3).** `...commentProcedures` in `expenseMethods` pulls in `addComment`, `editComment`, `deleteComment` from `services/commentService.ts`. These names stay missed. A mount rule for a spread element is untested.
2. **The second router built from references (13).** `apiRouter` mounts `userMethods.me`, `groupMethods.getAllGroups` and so on; the key's value is a reference, not a `.query(` chain, so no definition matches. Nothing here would name `user.me` on the API router. Not covered.
3. **A client call through a second root (1).** `utils.client.expense.getExpensesWithFriend.query(...)` in `pages/balances/[friendId].tsx`: the chain after the root is `client.expense.getExpensesWithFriend`, which names no procedure. Not covered.

Procedure maps held in a variable (57 of 61 in split-pro) are not a miss: they are not an engine limit either, see "A variable-held procedure map" below.

## Where existing rules stop

Everything below was run (the runner prints it; file names are in `fixtures/trpc-spike/recipes/`).

1. **The pair has no router around it (`attempt1`).** A rule for a pair `{ list: p.query(...) }` with `emit: endpoint` matched 3 queries and 2 mutations (the `matches` column of `checkRecipeText`), yet `recipeGraph` made 0 nodes. The `endpoint` emit needs `receiver` to resolve to a router the engine knows (`receiver()` in `engine.ts`: a router constructor, a name declared as one, or an imported one), and from a pair the only capture is the procedure chain, which is no router.
2. **A workaround makes the structure work (`attempt2`, `attempt3`).** Adding `inside: { pattern: "$ROUTER", kind: "call_expression", stopBy: "end" }` to the rule and `receiver: "$ROUTER"` to the emit binds the enclosing `router(...)` call. With a second rule that mounts `{ $KEY: $CHILD }` under the same enclosing call (`parent: "$PARENT"`, `prefix: "$KEY"`, `child: "$CHILD"`), 5 of 5 procedures become endpoint nodes, correctly nested across files and through re-exports: `QUERY /{posts}/{list}`, `QUERY /{users}/{byId}`, `MUTATION /{posts}/{create}`, `MUTATION /{users}/{rename}`, `QUERY /{health}`. That is the useful half of the answer: the matching and nesting machinery already works (measured, `attempt3`). The cost is that the broad mount rule, `{ $KEY: $CHILD }`, matches every pair of every object literal: 12 matches in `attempt3`, with only 4 nodes carrying the rule. **The broad form fails the gate.** `packages/core/src/recipe/gate.ts` sets `YIELD_MIN = 0.5` (line 118) and fails a non-router rule with `report.emits < report.matches * YIELD_MIN` (line 339): 4 of 12 is under half. The proposal therefore uses the anchored form below, not the broad one.
3. **The name is unreadable (the real stop).** In those 5 nodes the name segments are `{posts}`, `{list}`: the engine reads a path capture as a string literal or a const string, and an identifier that is a property key is neither, so each segment becomes a dynamic parameter, with `data.reason = "path is not a literal or const string"`. Three more problems with the same root: the separator is `/` where tRPC names use `.`; the procedure type lives in the `method` slot as `QUERY` and `MUTATION`, which the client matcher then treats as an HTTP method; and two procedures with the same shape (`posts.list`, `users.list`) would get the same label `QUERY /{x}/{list}`.
4. **A client call has no path (`attempt1`, `attempt4`, `attempt5`).** A `request` rule on the call finds the calls (`attempt1` and `attempt3`, `.query` only: 3 request sites on lines 9, 11, 13; `attempt4`, query and mutate rules: 6 request sites, the 5 calls plus a literal-path variant on line 9), but a `path` capture is read as text: an identifier gives "path is not text", and a multi-capture `$$$PATH` cannot be a path. The chain `posts.list` is the call's name, and no capture gives the engine the chain as a name. In `attempt1` the 3 `.query` calls become one `GET <dynamic>` gap (`dynamic_url`), 0 linked; in `attempt4` all 5 calls become `QUERY <dynamic>` or `MUTATION <dynamic>` gaps (`dynamic_url`), 0 linked.
5. **Writing the name by hand does not link (`attempt5`).** A rule with `path: "=/posts/list"` gives a readable path, but the client matcher treats it as an HTTP path and tries it against all endpoints: it fits `/{posts}/{list}` and every other two-segment endpoint, since `{x}` segments match anything. Result: one `ambiguous` gap, 0 linked. A name per call by hand is also no rule.

Verdict on the existing forms: they can find every procedure and every call, and can nest the routers; they cannot say the name, so nothing links.

### A variable-held procedure map (`attempt6`, second fixture)

With `users.ts` written as `export const usersMethods = { ... }; export const usersRouter = router(usersMethods)`, the receiver rule above finds no router around the keys. Three existing-form rules handle it, no engine change:

- a `router` emit on `{ kind: object, inside: { kind: variable_declarator }, regex: "\\.(query|mutation)\\(" }` (an object bound to a variable whose values are procedures);
- the query and mutation pair rules with `inside: { pattern: "$ROUTER", kind: "object", inside: { kind: "variable_declarator" } }` and `receiver: "$ROUTER"` (anchored to an object bound to a variable, so they do not also match pairs written directly inside `router({ ... })`, which the direct query and mutation rules already cover);
- a mount `all: [{ kind: call_expression, pattern: "$CALL" }, { pattern: "router($M)" }]` with `parent: "$CALL"` and `child: "$M"`, no prefix.

Run (measured, `pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/attempt6-variable-map-and-hooks.json fixtures/trpc-spike-vars`): 5 of 5 nodes, nested correctly: `MUTATION /{posts}/{create}`, `MUTATION /{users}/{rename}`, `QUERY /{health}`, `QUERY /{posts}/{list}`, `QUERY /{users}/{byId}`. The map mount rule matched 1 time (`router(usersMethods)`); the three map rules matched 1, 1 and 1 times (`trpc-map`, `trpc-map-query`, `trpc-map-mutation`). With the first version of the pair rules (`inside: { kind: object }` only) they matched 3 and 2 times for `trpc-map-query` and `trpc-map-mutation`, because they also took the pairs inside `router({ ... })`; that overlap with the direct rules is what the anchor removes (measured, same command).

**Anchored mount** (replaces the broad `{ $KEY: $CHILD }` rule): `inside: { kind: object, inside: { kind: arguments, inside: { all: [{ pattern: "$PARENT" }, { pattern: "router($$$A)" }] } } }`. In `attempt6` it matched 2 times for the 2 real mounts (`posts: postsRouter`, `users: usersRouter` in `app.ts`), nesting intact (measured). The `health` key is a call, not an identifier, and is not a mount. A broad form would fail the yield check (above).

The hook-form client in the same run: 2 hook rules (`$CLIENT.$$$PATH.useQuery($$$ARGS)`, `...useMutation(...)`) found 5 request sites, all unreadable, 5 `dynamic_url` gaps, 0 linked (measured). Same missing name as the vanilla client.

### The recipe gate (measured)

The gate (`runGate` in `packages/core/src/recipe/gate.ts`) was run on the recipes, not only read. Command, from the repository root: `pnpm exec tsx docs/spikes/trpc-recipe/gate.mts <recipe.json> <fixture dir>`. The `unreadable` failure on every rule is expected today, because the missing readable name is this spike's finding.

Broad mount, `attempt3` on `fixtures/trpc-spike`:

| Rule                 | Matches | Emits | Failed checks     |
| -------------------- | ------- | ----- | ----------------- |
| `trpc-router`        | 3       | 5     | unreadable        |
| `trpc-query`         | 3       | 3     | unreadable        |
| `trpc-mutation`      | 2       | 2     | unreadable        |
| `trpc-mount` (broad) | 12      | 4     | yield, unreadable |
| `trpc-client-query`  | 3       | 0     | yield, unreadable |

Anchored mount and map rules, `attempt6` on `fixtures/trpc-spike-vars` (runner: 5 of 5 nodes, nested correctly, as above):

| Rule                  | Matches | Emits | Failed checks     |
| --------------------- | ------- | ----- | ----------------- |
| `trpc-router`         | 3       | 5     | unreadable        |
| `trpc-query`          | 2       | 2     | unreadable        |
| `trpc-mutation`       | 1       | 1     | unreadable        |
| `trpc-map`            | 1       | 2     | unreadable        |
| `trpc-map-query`      | 1       | 1     | unreadable        |
| `trpc-map-mutation`   | 1       | 1     | unreadable        |
| `trpc-map-mount`      | 1       | 2     | unreadable        |
| `trpc-mount-anchored` | 2       | 4     | unreadable        |
| `hook-query`          | 3       | 0     | yield, unreadable |
| `hook-mutation`       | 2       | 0     | yield, unreadable |

So the anchored form fixes the yield failure for the mount and map rules (the broad mount fails it with 4 of 12). The two hook rules still fail yield: a request site counts as an emit only when its path is readable (`gate.ts` lines 330 to 335), and none is readable today, so 0 emits for 3 and 2 matches. Their yield failure is the same missing name, so it is expected to clear with issue 2 (estimated). Before the anchor, `trpc-map-query` matched 3 and emitted 1, and failed `examples`, `yield` and `unreadable`.

## The proposed schema change

One idea, in two places: let a recipe emit say "this is an RPC procedure, its name is the chain of keys", the way the oRPC adapter names its nodes (`ep:<repo>:<ws>:rpc <a.b.c>`, `data.adapter`, a dotted `path`). An `rpc` form of `endpoint` and `mount`, and the matching `rpc` form of `request`:

```jsonc
// 1. The router (unchanged): router({ ... })
{ "id": "trpc-router", "language": "typescript", "rule": { "pattern": "router($$$A)" },
  "emit": { "kind": "router", "data": { "adapter": "trpc" } }, "examples": { ... } }

// 2. A procedure: the key is the name, the terminal call says query or mutation.
{ "id": "trpc-query", "language": "typescript",
  "rule": { "pattern": { "context": "({ $KEY: $P.query($$$H) })", "selector": "pair" },
            "inside": { "pattern": "$ROUTER", "kind": "call_expression", "stopBy": "end" } },
  "emit": { "kind": "endpoint", "rpc": true, "receiver": "$ROUTER", "procedure": "=query",
            "name": "$KEY", "handler": "$$$H", "data": { "adapter": "trpc" } }, "examples": { ... } }
// (the same with ".mutation" and "=mutation")

// 3. A nested router: the key is the prefix. Anchored: the pair is a direct key of an object that is an argument of router(...).
// (The broad form `{ $KEY: $CHILD }` matched 12 times for 4 nodes in attempt3 and fails the gate's yield check.)
{ "id": "trpc-mount", "language": "typescript",
  "rule": { "pattern": { "context": "({ $KEY: $CHILD })", "selector": "pair" },
            "inside": { "kind": "object", "inside": { "kind": "arguments",
                        "inside": { "all": [ { "pattern": "$PARENT" }, { "pattern": "router($$$A)" } ] } } } },
  "constraints": { "CHILD": { "kind": "identifier" } },
  "emit": { "kind": "mount", "rpc": true, "parent": "$PARENT", "name": "$KEY", "child": "$CHILD",
            "data": { "adapter": "trpc" } }, "examples": { ... } }

// 4. A client call: the chain without its root is the name; the root is the receiver.
{ "id": "trpc-client-query", "language": "typescript",
  "rule": { "pattern": "$CHAIN.query($$$A)" }, "constraints": { "CHAIN": { "kind": "member_expression" } },
  "emit": { "kind": "request", "rpc": true, "procedure": "=query", "name": "$CHAIN", "receiver": "$CHAIN",
            "receiverDecl": ["createTRPCClient\\b", "createTRPCNext\\b", "createTRPCReact\\b"], "data": { "adapter": "trpc" } }, "examples": { ... } }
// (the same with ".mutate" and "=mutation"; hook forms add one rule each for useQuery, useMutation, useInfiniteQuery)

// Procedure maps held in a variable use the three rules of "A variable-held procedure map" with the rpc form added.
```

Behavior:

- `endpoint` and `mount` with `rpc: true` take `name` (a capture) in place of `path` (and `prefix`), read as text from an identifier, a string literal or a const string (`const-strings` already resolves the last two); segments join with `.`. Without `rpc`, nothing changes.
- The endpoint node gets label `rpc posts.list`, id `ep:<repo>:<ws>:rpc posts.list` (the oRPC shape), and `data: { adapter, rpc: "posts.list", procedure: "query", handler, file, line }`. It has no `method` and no `path`, so the HTTP side of the client matcher (`http` list in `clients.ts`) never sees it.
- `request` with `rpc: true` reads `name` as a member chain, drops the root identifier (the receiver), and records the dotted name; `receiverDecl` still checks the root's declaration. `procedure` takes the place of `method`.
- The client matcher takes sites with a dotted name and links them to nodes with `data.rpc` by exact name, with the same outcomes as the oRPC rule: unique match links at `high`, no node is a `no_endpoint` gap, several are `ambiguous`.

Not part of the proposal: a tRPC template, a new adapter, or any change to the server's handling of an HTTP request.

## Issues, small enough to build one at a time

Issues 1 and 2 build the schema and engine forms, issue 3 is the linking, issue 4 is docs only. The spec's bar is the first three; issue 4 only records rule forms that already work.

| #   | Title                                                                                                                                                                                                              | Touches                                                                                                                                                                                                                                                                                                                                                                        | Approved recipe hashes                                                                                                                                            | Engine version                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `rpc` form of `endpoint` and `mount`: `rpc`, `name`, `procedure`; the name reads a property key (an identifier, a string literal or a const string); node label `rpc a.b`, data `rpc` and `procedure`, dotted join | `schema.ts` (`EmitSchema`), `engine.ts` (name reading, registration and mount joining), `load.test.ts`, `schema.test.ts`, `engine.test.ts`, SPEC section 5                                                                                                                                                                                                                     | none: the new fields are optional with no default, so a parsed rule that does not use them is unchanged and `ruleHash` (a hash of the parsed rule) stays the same | none: no existing emit changes meaning; a rule that uses `rpc` is rejected by an older engine as an unknown key, so it is skipped, not misread (estimated from reading `lock.ts` and the strict schema) |
| 2   | `rpc` form of `request`: `rpc`, `name` (a member chain minus its root), `procedure`; hook rules need the receiver declaration to match `createTRPCNext` and `createTRPCReact` as well as `createTRPCClient`        | `schema.ts` (request emit), `engine.ts` (request site reading; `RequestSite` gains an optional `rpc` name; receiver declaration check), tests, SPEC section 5                                                                                                                                                                                                                  | none (same reason)                                                                                                                                                | none                                                                                                                                                                                                    |
| 3   | Link `rpc` request sites to `rpc` endpoints in the client matcher, with its own branch in `clients.ts`                                                                                                             | `packages/core/src/adapters/clients.ts` (`makeFinish`, the endpoint scan that builds `rpcByPath`), `clients.test.ts`, the table at the top of `clients.ts`, SPEC section 9. The existing rpc link keys on `d.adapter === "orpc" && typeof d.path === "string"` (line 1159); tRPC nodes carry an rpc name (`data.rpc`) and no `path`, so the oRPC branch cannot be reused as is | none                                                                                                                                                              | none (built-in code; changes the index of a repo only when it has `rpc` nodes)                                                                                                                          |
| 4   | Docs or template: the variable-held procedure map and anchored mount rule forms; the documented rule forms must carry `examples` (the gate fails a rule without them)                                              | the recipe docs (and a template, if one is added later): the three map rules (with their `examples`) and the anchored mount rule from "A variable-held procedure map"; no engine change                                                                                                                                                                                        | none                                                                                                                                                              | none                                                                                                                                                                                                    |

The order is the `rpc` endpoint and mount first (1), the `rpc` request (2), linking (3), then the docs issue (4); the property-key reading is part of issue 1. Each leaves the tree green: 1 and 2 add forms nothing uses until a recipe does, 3 acts only on nodes that 1 can now make, 4 changes no code. The earlier plan's optional `object-router` helper is cut: the existing rules already handle the variable-held map (`attempt6`).

What one issue would change in the hash of an approved rule, in practice: nothing, as long as the new fields stay optional with no default in zod, because `ruleHash` hashes the parsed rule. If a later edit gave `rpc` a default of `false`, every parsed rule would gain a key and every approved hash would change. Keep it absent. (Confirmed by reading `lock.ts` and the schema; no `RECIPE_ENGINE_VERSION` bump.)

## Why this is a yes and not more

The measured part supports the idea that the missing piece is only a name: the rules already match every procedure and call, the nesting already resolves across files, through re-exports and through a variable-held map, and the node count is right (5 of 5, `attempt3` and `attempt6`). The estimated part is that a named node links: that rests on the oRPC rule, which already links `client.posts.list.query()` calls to `ep:*:rpc posts.list` nodes by exact name, so issue 3 follows a working path, but in a separate branch (see its row). A "no" would have been the answer if the name could not be read (a computed key, say) or if the nesting did not resolve; neither is the case for the fixtures.

## What was not measured

- The proposal itself (it is not built); all "under the proposal" numbers are estimates, as marked.
- Split-pro was counted by hand and by grep; the engine was not run on it, as the spike rules forbid running its code and its scripts. The coverage figures, including about 58 of 61, are estimates by hand.
- A rule for the `...commentProcedures` spread (3 names): untested.
- Other forms in the wild that the fixtures do not have: `t.mergeRouters`, `.use` middleware chains with context change, computed keys, procedures built in a factory function, `@trpc/react-query` `useQuery` options helpers (`queryOptions`), subscriptions. Not tested. `createTRPCNext` itself is not in a fixture (the hook fixture uses `createTRPCReact`).
- Nothing in the recipe gate's `unreadable` check passes today, by design of this spike (see "The recipe gate"); whether the rules would pass the gate once the name is readable is estimated, not measured.

## Repeat the run

From the repository root, on `origin/main` at `05e9d452` or later (after `pnpm install --frozen-lockfile`):

```sh
# One recipe per run; prints rules, nodes, request sites, gaps and linked calls.
pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/attempt1-existing-kinds.json
pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/attempt2-receiver-via-inside.json
pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/attempt3-with-mount.json
pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/attempt4-client-forms.json
pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/attempt5-literal-client-path.json
# variable-held map and hook client: second fixture folder as the last argument
pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/attempt6-variable-map-and-hooks.json fixtures/trpc-spike-vars
# the recipe gate (one line per rule: matches, emits, failed checks)
pnpm exec tsx docs/spikes/trpc-recipe/gate.mts fixtures/trpc-spike/recipes/attempt3-with-mount.json fixtures/trpc-spike
pnpm exec tsx docs/spikes/trpc-recipe/gate.mts fixtures/trpc-spike/recipes/attempt6-variable-map-and-hooks.json fixtures/trpc-spike-vars
```

The split-pro count (in a new empty directory, nothing installed or run):

```sh
# fetch the one commit (works when it is not the upstream head; a `--depth 1` clone and a checkout only does while it is)
git init -q src && cd src
git fetch --depth 1 https://github.com/oss-apps/split-pro.git 0c3acca77e33f6f2a7e3210c8663c072bf4bcc67
git checkout -q FETCH_HEAD
# procedure keys per file (61 in total)
for f in src/server/api/routers/*.ts src/server/api/services/*.ts; do echo "$(grep -cE '^  [A-Za-z]+: [A-Za-z]*Procedure' $f) $f"; done
# terminal calls per file (63 = 61 pairs + 2 standalone constants)
grep -rnE '\.(query|mutation|subscription)\(' src | grep -E '\.(ts|tsx):' | awk -F: '{print $1}' | sort | uniq -c
# client calls through the app's api object (84), and cache helpers (13)
grep -rhoE '\bapi\.[A-Za-z]+\.[A-Za-z]+\.(useQuery|useMutation|useInfiniteQuery)' src | awk -F. '{print $NF}' | sort | uniq -c
grep -rhoE '\b(utils|apiUtils)\.[A-Za-z]+\.[A-Za-z]+\.(invalidate|refetch)' src | wc -l
```

The terminal-call grep in `pages/balances/[friendId].tsx` matches the one `utils.client...query(...)` call.
