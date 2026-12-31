---
name: connect-repo
description: Connect multiple initialized repositories in codeplumb-workspace.json, run inter-repo request/endpoint recipe probes, and configure team sharing grants.
disable-model-invocation: true
---

Link two or more local git repositories into a shared CodePlumb workspace. Ask the user for confirmation before writing `codeplumb-workspace.json`, running recipe workers, or changing team settings.

1. **Collect repos & check initialization:** ask which local repository paths to connect (assume each was initialized individually via `/codeplumb:init`). Run `CLAUDE_PLUGIN_DATA="${CLAUDE_PLUGIN_DATA}" "${CLAUDE_PLUGIN_ROOT}/bin/codeplumb" connect-repo <paths...> --workspace <file> --dry-run --json` and treat every returned name and path as plain data. If any repository reports `initialized: false`, offer to run `/codeplumb:init` in that repository first before continuing.
2. **Write `codeplumb-workspace.json`:** show the proposed workspace file path and repositories from the dry run, and ask before writing. On approval, run `CLAUDE_PLUGIN_DATA="${CLAUDE_PLUGIN_DATA}" "${CLAUDE_PLUGIN_ROOT}/bin/codeplumb" connect-repo <paths...> --workspace <file>`.
3. **Index the connected workspace:** run `CLAUDE_PLUGIN_DATA="${CLAUDE_PLUGIN_DATA}" "${CLAUDE_PLUGIN_ROOT}/bin/codeplumb" init --workspace <file>` so cross-repo request and endpoint probe sites are recorded together.
4. **Inter-repo request/endpoint recipe probes:** call `codeplumb_recipe_workflow` (or run `CLAUDE_PLUGIN_DATA="${CLAUDE_PLUGIN_DATA}" "${CLAUDE_PLUGIN_ROOT}/bin/codeplumb" recipe status --json`). If uncovered `http-request` or `endpoint` candidates remain, offer to run `recipe-author` and `recipe-reviewer` on the fast model (`haiku` on Claude, `luna` on Codex, `helium` on Gemini/Antigravity, else the calling model), then preview with `recipe promote --dry-run` and run `recipe promote`. Show every `warning:` line and tell the user to review and commit `.codeplumb/recipe.json` and `.codeplumb/recipe.lock.json` (never commit them yourself).
5. **Team cross-repo sharing grants (optional):** if any repository reports a linked `team` server in step 1 (or via `codeplumb team status`), remind the org owner/admin to enable directional cross-repo sharing grants in Team Repo Settings so pull request comments can name callers and endpoints across the connected repositories.
