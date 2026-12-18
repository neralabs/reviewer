#!/usr/bin/env bash
# Rerail module (docs/modules.md): installs Rerail, then scans and writes $MODULE_OUT/results.json (run.ts).
# Module inputs: RERAIL_CHANNEL, RERAIL_PACKS, RERAIL_REPO_PACKS. The base branch's .rerail/rerail.json decides which
# Rerail runs (install.sh), on RERAIL_CHANNEL when it names no channel; the scans read RERAIL_CHANNEL the same way.
# Everything Rerail keeps lives in $MODULE_HOME.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
export RERAIL_HOME="$MODULE_HOME/rerail-home"
# From the module's own folder, not the checkout this script starts in: an install reads nothing from the change.
(cd "$MODULE_HOME" && bash "$here/install.sh")
# The installed Rerail, ahead of any other on PATH.
export PATH="$MODULE_HOME/bin:$PATH"
exec node "$here/run.ts"
