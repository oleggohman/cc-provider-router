#!/usr/bin/env bash
# Prepares the /model check probe (scripts/probes/model-check-probe) for
# `--plugin-dir` and prints its directory.
#
# The manifest is tracked as manifest.json, not .claude-plugin/plugin.json: a
# nested plugin manifest in the published tree makes Claude Code reject the
# marketplace sync. This copies it to .claude-plugin/plugin.json (git-ignored)
# on every call, so it stays in step. Usage and the settings.json warning are
# in the header of hooks/register.ts.
#
# usage: PROBE_DIR="$(scripts/model-check-probe.sh)"

set -euo pipefail

DIR="$(cd "$(dirname "$0")/probes/model-check-probe" && pwd)"
mkdir -p "$DIR/.claude-plugin"
cp "$DIR/manifest.json" "$DIR/.claude-plugin/plugin.json"
printf '%s\n' "$DIR"
