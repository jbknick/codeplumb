# Rules inference acceptance

PRD bar: at least 80% of the rules `codeplumb init` infers are accepted on 5 public reference repositories. Not measured yet; picking the repositories is a separate piece of work.

## Procedure

1. Clone a reference repository at a pinned commit (full history not needed).
2. Run `codeplumb init` and keep `.codeplumb/rules.json`.
3. A reviewer who knows the repository reads `codeplumb rules` and marks each rule `accept` or `reject` (a rule is accepted when its `mayUse` list and `violations` are right as written).
4. Score: accepted rules / inferred rules. Record the commit, the counts and the reviewer's rejects with reasons.
5. Public repositories only; never commit output from a private repository.

## Reference repositories (placeholder)

| #   | Repository   | Commit | Inferred | Accepted |
| --- | ------------ | ------ | -------- | -------- |
| 1   | to be chosen |        |          |          |
| 2   | to be chosen |        |          |          |
| 3   | to be chosen |        |          |          |
| 4   | to be chosen |        |          |          |
| 5   | to be chosen |        |          |          |
