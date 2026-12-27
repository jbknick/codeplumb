#!/bin/sh
# The off switch: leave before Node starts when the marker is missing. Claude Code gives hooks CLAUDE_PROJECT_DIR.
[ -f "$CLAUDE_PROJECT_DIR/.codeplumb/pre-search" ] || exit 0
exec node "$(dirname "$0")/.build/hook.js"
