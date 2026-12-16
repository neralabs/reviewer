#!/usr/bin/env bash
# Rerail module: installs Rerail, then adds the caller's rule packs (by id).
#
#   RERAIL_PACKAGE_URL   secret; when set, installed from as is (npm spec or tarball URL), ahead of RERAIL_PACKAGE
#   RERAIL_PACKAGE       the rerail_package input: an npm spec, a tarball URL, or remote:<version>; when empty, the
#                        release pin/package.json pins, which the module is tested with, unless the base branch's
#                        .rerail/rerail.json names a core range npm has the pin outside of; then that range
#   RERAIL_PACKS         space-separated rule pack ids, each added with `rerail packs add`
#   RERAIL_PACK_TAG      the rerail_pack_tag input: when set, each of RERAIL_PACKS is added at that npm dist-tag; at
#                        canary, a pack with no version there is added at next, where every pack release publishes
#   MODULE_BASE_CHECKOUT the base branch's checkout, for its .rerail/rerail.json
#   RESULTS_SINK_URL     for remote:<version>: the results sink, which also serves the Rerail tarball at
#   RESULTS_SINK_TOKEN   <RESULTS_SINK_URL>/v1/packages/rerail/<version>.tgz, with this bearer token
#
# remote:<version> downloads over https only. The token goes to curl in a header file, not on its command line,
# and curl doesn't send it on to the host a redirect points at (a short-lived storage URL). The secrets are unset
# before npm runs.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

if [ -n "${RERAIL_PACK_TAG:-}" ] && ! [[ "$RERAIL_PACK_TAG" =~ ^[A-Za-z][0-9A-Za-z._-]*$ ]]; then
  echo "::error::rerail_pack_tag must be an npm dist-tag, such as next"
  exit 1
fi

source="${RERAIL_PACKAGE_URL:-${RERAIL_PACKAGE:-}}"
if [ -z "$source" ]; then
  # Not a remote: download, so drop sink secrets before any npm lookup or install runs.
  unset RESULTS_SINK_URL RESULTS_SINK_TOKEN RERAIL_PACKAGE_URL
  pin="$(node -p 'require(process.argv[1]).dependencies?.["@neralabs/rerail"] ?? ""' "$here/pin/package.json" 2>/dev/null || true)"
  if ! [[ "$pin" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
    echo "::error::rerail_package is empty, and modules/rerail/pin/package.json pins no exact @neralabs/rerail version to install instead"
    exit 1
  fi
  source="@neralabs/rerail@$pin"
  core=""
  if [ -n "${MODULE_BASE_CHECKOUT:-}" ] && ! core="$(node "$here/release.ts" "$MODULE_BASE_CHECKOUT")"; then
    echo "$core"
    exit 1
  fi
  if [ -n "$core" ]; then
    # npm, asked from here (the module's home, never the change's checkout), lists the releases inside the range.
    view_status=0
    inside="$(npm view "@neralabs/rerail@$core" version --json)" || view_status=$?
    if [ "$view_status" -ne 0 ] && ! grep -q 'No match found for version' <<< "$inside"; then
      exit "$view_status"
    fi
    if [ "$view_status" -ne 0 ] || [ -z "$inside" ]; then
      echo "::error::the base branch's .rerail/rerail.json needs Rerail $core, and npm has no @neralabs/rerail release in that range"
      exit 1
    fi
    if ! grep -Fq "\"$pin\"" <<< "$inside"; then
      echo "Rerail module: the base branch's .rerail/rerail.json needs Rerail $core, which the pinned $pin is outside, so npm picks the release"
      source="@neralabs/rerail@$core"
    fi
  fi
fi

if [ -z "${RERAIL_PACKAGE_URL:-}" ] && [[ "$source" == remote:* ]]; then
  version="${source#remote:}"
  if ! [[ "$version" =~ ^[0-9A-Za-z][0-9A-Za-z.+-]*$ ]]; then
    echo "::error::rerail_package remote:<version> needs a plain version, such as remote:0.2.0"
    exit 1
  fi
  if [ -z "${RESULTS_SINK_URL:-}" ] || [ -z "${RESULTS_SINK_TOKEN:-}" ]; then
    echo "::error::rerail_package remote:<version> needs the secrets RESULTS_SINK_URL and RESULTS_SINK_TOKEN"
    exit 1
  fi
  if [[ "$RESULTS_SINK_URL" != https://* ]]; then
    echo "::error::RESULTS_SINK_URL must be https"
    exit 1
  fi
  dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/rerail.XXXXXX")"
  headers="$dir/headers"
  (umask 077 && printf 'Authorization: Bearer %s\n' "$RESULTS_SINK_TOKEN" > "$headers")
  tarball="$dir/rerail-$version.tgz"
  status=0
  curl --fail --silent --show-error --location --proto '=https' --max-redirs 3 \
    --retry 3 --retry-all-errors --connect-timeout 10 --max-time 300 \
    --header "@$headers" --output "$tarball" \
    "${RESULTS_SINK_URL%/}/v1/packages/rerail/$version.tgz" || status=$?
  rm -f "$headers"
  if [ "$status" -ne 0 ]; then
    echo "::error::could not download Rerail $version from the results sink (curl exit $status)"
    exit 1
  fi
  source="$tarball"
fi

# Nothing after this needs the remote, so neither npm nor Rerail's install scripts get its token.
unset RESULTS_SINK_URL RESULTS_SINK_TOKEN RERAIL_PACKAGE_URL
# Scripts stay on: Rerail's postinstall places its native engine.
npm install --global "$source"
rerail --version
for pack in ${RERAIL_PACKS:-}; do
  if [ "${RERAIL_PACK_TAG:-}" != canary ]; then
    rerail packs add "${pack}${RERAIL_PACK_TAG:+@$RERAIL_PACK_TAG}"
    continue
  fi
  # Rerail publishes its engine to canary and its packs to next (Rerail's PACK_FALLBACK_TAG): a pack with no version
  # on canary is added at next, as Rerail itself fetches one.
  status=0
  out="$(rerail packs add "$pack@canary" 2>&1)" || status=$?
  [ -z "$out" ] || printf '%s\n' "$out"
  if [ "$status" -ne 0 ]; then
    if ! grep -Eq 'ETARGET|No matching version found|notarget|E404' <<< "$out"; then
      exit "$status"
    fi
    echo "Rerail module: $pack has no version on npm's canary tag, so it is added at next"
    rerail packs add "$pack@next"
  fi
done
