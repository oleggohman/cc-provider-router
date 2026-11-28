#!/usr/bin/env bash
# Prepares the test-only fetch observer (tests/observer-plugin) for
# `--plugin-dir` and prints its directory.
#
# The observer's manifest is tracked as tests/observer-plugin/manifest.json,
# not .claude-plugin/plugin.json: a nested plugin manifest in the published
# tree makes Claude Code reject the marketplace sync. This copies it to
# .claude-plugin/plugin.json (git-ignored) on every call, so it stays in step.
#
# usage: OBSERVER_DIR="$(scripts/observer-plugin.sh)"

set -euo pipefail

DIR="$(cd "$(dirname "$0")/../tests/observer-plugin" && pwd)"
mkdir -p "$DIR/.claude-plugin"
cp "$DIR/manifest.json" "$DIR/.claude-plugin/plugin.json"
printf '%s\n' "$DIR"
