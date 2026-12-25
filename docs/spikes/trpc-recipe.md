**Verdict: YES, with a caveat.** On the fixture, an `rpc` form of `endpoint`, `mount` and `request` would record every procedure (5 of 5) and every call (5 of 5) by rules alone, and the work splits into four issues that can be built one at a time. The caveat: this is an estimate, not a run, because the proposal is not built; and on a real repository the rules alone would cover only 4 of 61 procedures until a fifth, optional change lands (see "What the proposal misses").

# Spike: can recipe rules record tRPC procedures and client calls?

Issue #455, part of #448. Question: can recipe rules record tRPC procedures as endpoints and tRPC client calls as requests, without a new adapter? Bar from the issue: every procedure and call of the fixture is recorded by rules alone under the proposal, and the schema change is listed as issues small enough to build one at a time. No product code changes in this branch.

How numbers are marked: **measured** means a command in "Repeat the run" printed it; **estimated** means it follows from reading the code or from the measured output, with the reason given.

## Setup

- Base: `origin/main` at `05e9d452` (the `request` emit, `leading-base`, mount prefixes through re-exports and factory returns are all in it).
- Fixture: `fixtures/trpc-spike/` (source files only, a scratch folder for this spike; not installed, not run). Two nested routers (`posts`, `users`) under one root (`appRouter`), plus one procedure on the root:
  - procedures (5): `posts.list` (query), `posts.create` (mutation), `users.byId` (query), `users.rename` (mutation), `health` (query, on the root);
  - client (`client/api.ts`): 5 calls on one `createTRPCClient` instance, one per procedure (3 `.query(...)`, 2 `.mutate(...)`).
- Fixture folders are not picked up by any test glob or lock check: `FixtureName` in `packages/core/test/helpers/fixture.ts` is a closed list, tests name their fixture folders, and `biome.json` ignores `**/fixtures`. Adding the folder broke nothing.
- Recipes that were tried are in `fixtures/trpc-spike/recipes/` (`attempt1` to `attempt5`); the runner is `docs/spikes/trpc-recipe/run.mts`.
- The runner copies the fixture into a throwaway git repo, commits the recipe as `.codeplumb/recipe.json`, and runs `checkRecipeText`, `recipeGraph` (the nodes and request sites a recipe makes) and a full `indexRepo` with the recipe adapter and the client matcher (`clients.ts`, `makeFinish`), then prints nodes, request sites, gaps and linked calls. The recipe has no lock file in this run, so its rules apply as unreviewed; that does not affect what they match.

## Counts

### Fixture

|                                       | Procedures (5)                                                                                   | Client calls (5)                                                                                         |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Recorded today (measured, `attempt3`) | 5 nodes, nested correctly, **0 with a readable name** (`QUERY /{posts}/{list}`)                  | 5 request sites found by rules, **0 with a readable path, 0 linked** (5 calls end as `dynamic_url` gaps) |
| Under the proposal (estimated)        | 5 nodes `rpc posts.list`, `rpc posts.create`, `rpc users.byId`, `rpc users.rename`, `rpc health` | 5 request sites, 5 linked to those nodes                                                                 |

Why the estimate holds: in the measured run the rules already match 5 of 5 procedure pairs and 5 of 5 call sites, and the engine already resolves the router nesting through the re-exports (`appRouter` to `postsRouter` in another file). Only the name is missing. The proposal adds the name; it does not change what is matched.

### Public repository: `oss-apps/split-pro` (MIT), commit `0c3acca77e33f6f2a7e3210c8663c072bf4bcc67`

A tRPC app on Next.js (`createTRPCNext`), 350 TypeScript files. Counted by hand (grep plus reading); its code was not installed or run, and the engine was not run on it. So the right-hand column is **estimated**: what each rule form would match, judged from the measured fixture behavior.

| What                                                                                            | Counted by hand                          | Covered by the proposal as specified (issues 1 to 4)     | Covered with the optional issue 5 |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------- | --------------------------------- |
| Procedure definitions (a key with a `.query(` or `.mutation(` chain)                            | 61                                       | 4                                                        | 58                                |
| Names the app router serves (`appRouter`: `group`, `user`, `bankTransactions`, `expense`)       | 61                                       | 4                                                        | 58                                |
| Names the public API router serves (`apiRouter`, built from references to the same definitions) | 13                                       | 0                                                        | 0                                 |
| Client request calls (`api.<a>.<b>.useQuery`, `useMutation`, `useInfiniteQuery`)                | 84 (38 + 43 + 3; 60 distinct procedures) | 84 (needs 3 more rules, same form)                       | 84                                |
| Client request call through another root (`utils.client.<a>.<b>.query(...)`)                    | 1                                        | 0                                                        | 0                                 |
| Cache helper calls (`utils.<a>.<b>.invalidate()`, `refetch()`)                                  | 13                                       | not requests, skipped on purpose (as the oRPC rule does) | skipped                           |

The 61 definitions by file: `routers/bankTransactions.ts` 4, `routers/expense.ts` 15, `routers/group.ts` 15, `routers/user.ts` 24, `services/commentService.ts` 3. Two more procedures are standalone constants that only `apiRouter` mounts (`getOwnExpensesApiProcedure` in `user.ts`, `addOrEditExpenseApiProcedure` in `expense.ts`); they are not in the 61 and not counted as app names. Test callers (`appRouter.createCaller(...)` in `src/tests`, 2 sites) are server-side direct calls, not requests, and are left out.

#### What the proposal misses

1. **Procedure maps held in a variable (57 of 61).** `expense.ts`, `group.ts`, `user.ts` and `commentService.ts` define `export const userMethods = { me: protectedProcedure.query(...), ... }` and then `export const userRouter = createTRPCRouter(userMethods)`. The key has no router call around it, so the receiver rule (see "Where existing rules stop") finds nothing. I reproduced this on a fixture variant: with `usersRouter = router(usersMethods)`, the 2 users procedures were not recorded (3 nodes instead of 5; measured, scratch copy outside the worktree). Only `bankTransactions.ts` (4) writes the keys directly inside the router call. Issue 5 below closes 54 of the 57 (expense 15, group 15, user 24).
2. **A spread into the map (3).** `...commentProcedures` in `expenseMethods` pulls in `addComment`, `editComment`, `deleteComment` from `services/commentService.ts`. Not covered even with issue 5.
3. **The second router built from references (13).** `apiRouter` mounts `userMethods.me`, `groupMethods.getAllGroups` and so on; the key's value is a reference, not a `.query(` chain, so no definition matches. Nothing here would name `user.me` on the API router. Not covered.
4. **A client call through a second root (1).** `utils.client.expense.getExpensesWithFriend.query(...)` in `pages/balances/[friendId].tsx`: the chain after the root is `client.expense.getExpensesWithFriend`, which names no procedure. Not covered.

## Where existing rules stop

Everything below was run (the runner prints it; file names are in `fixtures/trpc-spike/recipes/`).

1. **The pair has no router around it (`attempt1`).** A rule for a pair `{ list: p.query(...) }` with `emit: endpoint` matched 3 queries and 2 mutations (the `matches` column of `checkRecipeText`), yet `recipeGraph` made 0 nodes. The `endpoint` emit needs `receiver` to resolve to a router the engine knows (`receiver()` in `engine.ts`: a router constructor, a name declared as one, or an imported one), and from a pair the only capture is the procedure chain, which is no router.
2. **A workaround makes the structure work (`attempt2`, `attempt3`).** Adding `inside: { pattern: "$ROUTER", kind: "call_expression", stopBy: "end" }` to the rule and `receiver: "$ROUTER"` to the emit binds the enclosing `router(...)` call. With a second rule that mounts `{ $KEY: $CHILD }` under the same enclosing call (`parent: "$PARENT"`, `prefix: "$KEY"`, `child: "$CHILD"`), 5 of 5 procedures become endpoint nodes, correctly nested across files and through re-exports: `QUERY /{posts}/{list}`, `QUERY /{users}/{byId}`, `MUTATION /{posts}/{create}`, `MUTATION /{users}/{rename}`, `QUERY /{health}`. (A scratch copy with an inline `admin: router({...})` also nested: `/{admin}/{stats}`, with the mount's child constraint allowing a call expression.) That is the useful half of the answer: the matching and nesting machinery already works. The cost is that the mount rule, `{ $KEY: $CHILD }`, matches every pair of every object literal (12 matches in a 6-file fixture), which a gate that measures precision would not like.
3. **The name is unreadable (the real stop).** In those 5 nodes the name segments are `{posts}`, `{list}`: the engine reads a path capture as a string literal or a const string, and an identifier that is a property key is neither, so each segment becomes a dynamic parameter, with `data.reason = "path is not a literal or const string"`. Three more problems with the same root: the separator is `/` where tRPC names use `.`; the procedure type lives in the `method` slot as `QUERY` and `MUTATION`, which the client matcher then treats as an HTTP method; and two procedures with the same shape (`posts.list`, `users.list`) would get the same label `QUERY /{x}/{list}`.
4. **A client call has no path (`attempt1`, `attempt4`, `attempt5`).** A `request` rule on `$C.$A.$B.query($$$X)` finds all 5 calls (6 request sites with the literal-path variant on one line), but a `path` capture is read as text: an identifier gives "path is not text", and a multi-capture `$$$PATH` cannot be a path. The chain `posts.list` is the call's name, and no capture gives the engine the chain as a name. All 5 calls become `QUERY <dynamic>` or `MUTATION <dynamic>` gaps (`dynamic_url`), 0 linked.
5. **Writing the name by hand does not link (`attempt5`).** A rule with `path: "=/posts/list"` gives a readable path, but the client matcher treats it as an HTTP path and tries it against all endpoints: it fits `/{posts}/{list}` and every other two-segment endpoint, since `{x}` segments match anything. Result: one `ambiguous` gap, 0 linked. A name per call by hand is also no rule.

Verdict on the existing forms: they can find every procedure and every call, and can nest the routers; they cannot say the name, so nothing links.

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

// 3. A nested router: the key is the prefix.
{ "id": "trpc-mount", "language": "typescript",
  "rule": { "pattern": { "context": "({ $KEY: $CHILD })", "selector": "pair" },
            "inside": { "pattern": "$PARENT", "kind": "call_expression", "stopBy": "end" } },
  "constraints": { "CHILD": { "any": [ { "kind": "identifier" }, { "kind": "call_expression" } ] } },
  "emit": { "kind": "mount", "rpc": true, "parent": "$PARENT", "name": "$KEY", "child": "$CHILD",
            "data": { "adapter": "trpc" } }, "examples": { ... } }

// 4. A client call: the chain without its root is the name; the root is the receiver.
{ "id": "trpc-client-query", "language": "typescript",
  "rule": { "pattern": "$CHAIN.query($$$A)" }, "constraints": { "CHAIN": { "kind": "member_expression" } },
  "emit": { "kind": "request", "rpc": true, "procedure": "=query", "name": "$CHAIN", "receiver": "$CHAIN",
            "receiverDecl": ["createTRPCClient\\b"], "data": { "adapter": "trpc" } }, "examples": { ... } }
// (the same with ".mutate" and "=mutation"; hook forms add one rule each for useQuery, useMutation, useInfiniteQuery)
```

Behavior:

- `endpoint` and `mount` with `rpc: true` take `name` (a capture) in place of `path` (and `prefix`), read as text from an identifier, a string literal or a const string (`const-strings` already resolves the last two); segments join with `.`. Without `rpc`, nothing changes.
- The endpoint node gets label `rpc posts.list`, id `ep:<repo>:<ws>:rpc posts.list` (the oRPC shape), and `data: { adapter, rpc: "posts.list", procedure: "query", handler, file, line }`. It has no `method` and no `path`, so the HTTP side of the client matcher (`http` list in `clients.ts`) never sees it.
- `request` with `rpc: true` reads `name` as a member chain, drops the root identifier (the receiver), and records the dotted name; `receiverDecl` still checks the root's declaration. `procedure` takes the place of `method`.
- The client matcher takes sites with a dotted name and links them to nodes with `data.rpc` by exact name, with the same outcomes as the oRPC rule: unique match links at `high`, no node is a `no_endpoint` gap, several are `ambiguous`.

Not part of the proposal: a tRPC template, a new adapter, or any change to the server's handling of an HTTP request.

## Issues, small enough to build one at a time

Issues 1 to 4 are the bar. Issue 5 is optional and lifts the real-repository coverage from 4 of 61 to 58 of 61.

| #            | Title                                                                                                                                                                        | Touches                                                                                                                                                                    | Approved recipe hashes                                                                                                                                            | Engine version                                                                                                                                                                                          |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1            | Read a property key as a name (helper function in the engine; no schema change)                                                                                              | `packages/core/src/recipe/engine.ts` (path and name reading), test                                                                                                         | none                                                                                                                                                              | no bump (internal function; the name is not used by any rule yet)                                                                                                                                       |
| 2            | `rpc` form of `endpoint` and `mount`: `rpc`, `name`, `procedure`; node label `rpc a.b`, data `rpc` and `procedure`, dotted join                                              | `schema.ts` (`EmitSchema`), `engine.ts` (registration and mount joining), `load.test.ts`, `schema.test.ts`, `engine.test.ts`, SPEC section 5                               | none: the new fields are optional with no default, so a parsed rule that does not use them is unchanged and `ruleHash` (a hash of the parsed rule) stays the same | none: no existing emit changes meaning; a rule that uses `rpc` is rejected by an older engine as an unknown key, so it is skipped, not misread (estimated from reading `lock.ts` and the strict schema) |
| 3            | `rpc` form of `request`: `rpc`, `name` (a member chain minus its root), `procedure`                                                                                          | `schema.ts` (request emit), `engine.ts` (request site reading; `RequestSite` gains an optional `rpc` name), tests, SPEC section 5                                          | none (same reason)                                                                                                                                                | none                                                                                                                                                                                                    |
| 4            | Link `rpc` request sites to `rpc` endpoints in the client matcher                                                                                                            | `packages/core/src/adapters/clients.ts` (`makeFinish`, the endpoint scan that builds `rpcByPath`), `clients.test.ts`, the table at the top of `clients.ts`, SPEC section 9 | none                                                                                                                                                              | none (built-in code; changes the index of a repo only when it has `rpc` nodes)                                                                                                                          |
| 5 (optional) | Procedure maps held in a variable: a receiver form that resolves an object literal to the router that is built from it (`router(xMethods)`), as a new helper `object-router` | `schema.ts` (`HELPER_NAMES`), `engine.ts` (`receiver()`), new helper file and test                                                                                         | none for existing recipes; a recipe that lists the new helper changes its own shell hash                                                                          | none, because the helper is opt-in (a helper name in a recipe's shell) and no existing rule resolves differently (estimated)                                                                            |

Order: 1, 2, 3, 4, then 5. Each leaves the tree green: 1 adds an unused function, 2 and 3 add forms nothing uses until a recipe does, 4 acts only on nodes that 2 can now make.

What one issue would change in the hash of an approved rule, in practice: nothing, as long as the new fields stay optional with no default in zod, because `ruleHash` hashes the parsed rule. If a later edit gave `rpc` a default of `false`, every parsed rule would gain a key and every approved hash would change. Keep it absent.

## Why this is a yes and not more

The measured part supports the idea that the missing piece is only a name: the rules already match every procedure and call, the nesting already resolves across files and through re-exports, and the node count is right (5 of 5). The estimated part is that a named node links: that rests on the oRPC rule, which already links `client.posts.list.query()` calls to `ep:*:rpc posts.list` nodes by exact name, so issue 4 reuses a working path. A "no" would have been the answer if the name could not be read (a computed key, say) or if the nesting did not resolve; neither is the case for the fixture.

## What was not measured

- The proposal itself (it is not built); all "under the proposal" numbers are estimates, as marked.
- Split-pro was counted by hand and by grep; the engine was not run on it, as the spike rules forbid running its code and its scripts. The coverage columns are estimates.
- Other forms in the wild that this fixture does not have: `t.mergeRouters`, `router.createCaller`-style server calls in real code paths, `.use` middleware chains with context change, computed keys, procedures built in a factory function, `@trpc/react-query` `useQuery` options helpers (`queryOptions`), subscriptions. Not tested.
- Whether a gate's yield and precision checks accept the broad `{ $KEY: $CHILD }` mount rule: the fixture produced 12 matches for 2 real mounts; the gate was not run.

## Repeat the run

From the repository root, on `origin/main` at `05e9d452` or later (after `pnpm install --frozen-lockfile`):

```sh
# One recipe per run; prints rules, nodes, request sites, gaps and linked calls.
pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/attempt1-existing-kinds.json
pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/attempt2-receiver-via-inside.json
pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/attempt3-with-mount.json
pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/attempt4-client-forms.json
pnpm exec tsx docs/spikes/trpc-recipe/run.mts fixtures/trpc-spike/recipes/attempt5-literal-client-path.json
```

The split-pro count (in a new empty directory, nothing installed or run):

```sh
git clone --depth 1 https://github.com/oss-apps/split-pro.git src && cd src && git checkout 0c3acca77e33f6f2a7e3210c8663c072bf4bcc67
# procedure keys per file (61 in total)
for f in src/server/api/routers/*.ts src/server/api/services/*.ts; do echo "$(grep -cE '^  [A-Za-z]+: [A-Za-z]*Procedure' $f) $f"; done
# terminal calls per file (63 = 61 pairs + 2 standalone constants)
grep -rnE '\.(query|mutation|subscription)\(' src | grep -E '\.(ts|tsx):' | awk -F: '{print $1}' | sort | uniq -c
# client calls through the app's api object (84), and cache helpers (13)
grep -rhoE '\bapi\.[A-Za-z]+\.[A-Za-z]+\.(useQuery|useMutation|useInfiniteQuery)' src | awk -F. '{print $NF}' | sort | uniq -c
grep -rhoE '\b(utils|apiUtils)\.[A-Za-z]+\.[A-Za-z]+\.(invalidate|refetch)' src | wc -l
```

The terminal-call grep in `pages/balances/[friendId].tsx` matches the one `utils.client...query(...)` call.
