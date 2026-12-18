#!/usr/bin/env bash
# Rerail module: installs the Rerail the base branch's configuration resolves to, with Rerail's own installer, then
# adds the caller's rule packs (by id).
#
#   MODULE_BASE_CHECKOUT the base branch's checkout: its .rerail/rerail.json (`core` range, `channel`, `packs`)
#                        decides the core and the packs, as `rerail config resolve` reads it
#   MODULE_HOME          the module's own folder: the install goes to $MODULE_HOME/rerail-install, and
#                        $MODULE_HOME/bin/rerail links to the installed binary (run.sh puts that folder first on PATH)
#   RERAIL_CHANNEL       the channel input: latest, next or canary, the channel for a configuration that names
#                        none (`--channel`); empty, Rerail's own default, latest. The file's channel always wins
#   RERAIL_PACKS         space-separated rule pack ids, each added with `rerail packs add`
#
# The installer is `rerail config install` of the bootstrap (installer below), run once with npx: it reads the file,
# resolves its channel to exact versions and installs them. The bootstrap only installs; the installed core scans.
# It runs from here, the module's home, never from the change's checkout, whose .npmrc could choose the registry.
set -euo pipefail

: "${MODULE_BASE_CHECKOUT:?must be a checkout of the base branch}"
: "${MODULE_HOME:?must be the folder of the module}"
prefix="$MODULE_HOME/rerail-install"
report="$MODULE_HOME/rerail-install.json"
channel_arg=()
case "${RERAIL_CHANNEL:-}" in
  "") ;;
  latest | next | canary) channel_arg=(--channel "$RERAIL_CHANNEL") ;;
  *)
    echo "::error::channel must be latest, next or canary"
    exit 1
    ;;
esac

# installer <arguments>: `rerail config install <arguments>` of npm's latest, its report in $report. While latest has
# no installer (a release before 0.3.3 says `Unknown command: config`, or prints `config`'s usage without `install`),
# canary's instead: so the bootstrap moves to latest by itself once latest has `config install`. Any other failure of
# latest's run is the install's own result, never a reason to try canary.
installer() {
  local err status=0
  err="$(mktemp)"
  npx --yes @neralabs/rerail@latest config install "$@" > "$report" 2> "$err" || status=$?
  if [ "$status" -ne 0 ] && [ ! -s "$report" ] &&
    { grep -qx 'rerail: Unknown command: config' "$err" || grep '^rerail: Usage: rerail config ' "$err" | grep -qv 'config install'; }; then
    rm -f "$err"
    echo "Rerail module: @neralabs/rerail@latest has no \`rerail config install\`, so canary's runs"
    npx --yes @neralabs/rerail@canary config install "$@" > "$report"
    return
  fi
  cat "$err" >&2
  rm -f "$err"
  return "$status"
}

status=0
installer --repo "$MODULE_BASE_CHECKOUT" --prefix "$prefix" ${channel_arg[@]+"${channel_arg[@]}"} --json || status=$?
# The installer's report (rerail.install/1): what it resolved (rerail.resolve/1), its problems, and the binary.
# shellcheck disable=SC2016 # ${…} is JavaScript template interpolation
bin="$(node -e '
  const fs = require("node:fs");
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  } catch {
    console.log("::error::Rerail module: the installer printed no rerail.install/1 report");
    process.exit(1);
  }
  for (const p of doc.problems ?? []) console.log(`::error::Rerail module: ${p.file ? `${p.file}: ` : ""}${p.message}`);
  if (process.argv[2] !== "0" || doc.schema !== "rerail.install/1" || typeof doc.bin !== "string") process.exit(1);
  const { channel, core, packs } = doc.resolve;
  // `from`: the tag the version came from, which the channel ladder may take below the channel.
  const listed = packs.map((p) => `${p.packageName}@${p.version}${p.pinned ? "" : ` (${p.from ?? channel})`}`);
  process.stderr.write(`Rerail module: channel ${channel}, core ${core.version} (range ${core.range ?? "none"})${listed.length ? `, packs ${listed.join(", ")}` : ""}\n`);
  console.log(doc.bin);
' "$report" "$status")" || { printf '%s\n' "$bin"; exit 1; }
if [[ "$bin" != /* ]] || [ ! -x "$bin" ]; then
  echo "::error::Rerail module: the installer named no executable Rerail (${bin:0:200})"
  exit 1
fi
mkdir -p "$MODULE_HOME/bin"
ln -sfn "$bin" "$MODULE_HOME/bin/rerail"
"$bin" --version
for pack in ${RERAIL_PACKS:-}; do
  "$bin" packs add "$pack"
done
