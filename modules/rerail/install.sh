#!/usr/bin/env bash
# Rerail module: installs the Rerail the base branch's configuration resolves to, with Rerail's own installer, then
# adds the caller's rule packs (by id).
#
#   MODULE_BASE_CHECKOUT the base branch's checkout: its .rerail/rerail.json (`core` range, `channel`, `packs`)
#                        decides the core and the packs, as `rerail config resolve` reads it
#   MODULE_HOME          the module's own folder: the install goes to $MODULE_HOME/rerail-install, and
#                        $MODULE_HOME/bin/rerail links to the installed binary (run.sh puts that folder first on PATH)
#   RERAIL_CHANNEL       the rerail_channel input: latest, next or canary, the channel for a configuration that names
#                        none (`--default-channel`); empty, Rerail's own default, latest. The file's channel always wins
#   RERAIL_PACKS         space-separated rule pack ids, each added with `rerail packs add`
#
# The installer is `rerail config install` of the bootstrap release below, run once with npx: it reads the file,
# resolves its channel to exact versions and installs them. The bootstrap only installs; the installed core scans.
# It runs from here, the module's home, never from the change's checkout, whose .npmrc could choose the registry.
set -euo pipefail

# The bootstrap tag: `canary` until a release with `rerail config install` (0.3.3) reaches npm's `latest`, then
# `latest` (docs/rerail.md, "Which Rerail runs").
BOOTSTRAP=canary

: "${MODULE_BASE_CHECKOUT:?must be a checkout of the base branch}"
: "${MODULE_HOME:?must be the folder of the module}"
prefix="$MODULE_HOME/rerail-install"
report="$MODULE_HOME/rerail-install.json"
default_channel=()
case "${RERAIL_CHANNEL:-}" in
  "") ;;
  latest | next | canary) default_channel=(--default-channel "$RERAIL_CHANNEL") ;;
  *)
    echo "::error::rerail_channel must be latest, next or canary"
    exit 1
    ;;
esac

status=0
npx --yes "@neralabs/rerail@$BOOTSTRAP" config install --repo "$MODULE_BASE_CHECKOUT" --prefix "$prefix" \
  ${default_channel[@]+"${default_channel[@]}"} --json > "$report" || status=$?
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
  const listed = packs.map((p) => `${p.packageName}@${p.version}${p.pinned ? "" : ` (${channel})`}`);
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
