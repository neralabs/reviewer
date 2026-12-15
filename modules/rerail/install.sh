#!/usr/bin/env bash
# Rerail module: installs Rerail, then adds the caller's rule packs (by id).
#
#   RERAIL_PACKAGE_URL   secret; when set, installed from as is (npm spec or tarball URL), ahead of RERAIL_PACKAGE
#   RERAIL_PACKAGE       the rerail_package input: an npm spec, a tarball URL, or remote:<version>; when empty, the
#                        first of: @neralabs/rerail at RERAIL_PACK_TAG; the base branch's .rerail/rerail.json core
#                        range, when the pin is outside it (release.ts); the release pin/package.json pins, which the
#                        module is tested with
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
  if [ -n "${RERAIL_PACK_TAG:-}" ]; then
    # One input moves the engine and the packs together. At canary, fall back to next until a canary tag exists on npm.
    engine_tag="$RERAIL_PACK_TAG"
    if [ "$engine_tag" = canary ]; then
      view_status=0
      view_out="$(npm view @neralabs/rerail@canary version --json 2>&1)" || view_status=$?
      if [ "$view_status" -ne 0 ] || [ -z "$view_out" ]; then
        if [ "$view_status" -ne 0 ] && ! grep -Eq '"code"[[:space:]]*:[[:space:]]*"E404"|E404|ETARGET|notarget' <<< "$view_out"; then
          [ -z "$view_out" ] || printf '%s\n' "$view_out" >&2
          exit "$view_status"
        fi
        echo "Rerail module: @neralabs/rerail has no version on npm's canary tag, so @neralabs/rerail@next is installed"
        engine_tag="next"
      fi
    fi
    source="@neralabs/rerail@$engine_tag"
  else
    pin="$(node -p 'require(process.argv[1]).dependencies?.["@neralabs/rerail"] ?? ""' "$here/pin/package.json" 2>/dev/null || true)"
    if ! [[ "$pin" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
      echo "::error::rerail_package is empty, and modules/rerail/pin/package.json pins no exact @neralabs/rerail version to install instead"
      exit 1
    fi
    release="$pin"
    if [ -n "${MODULE_BASE_CHECKOUT:-}" ]; then
      # The pin, or the newest release inside the base branch's .rerail/rerail.json core range when the pin is outside.
      # npm is asked from here, the module's home, never from the change's checkout.
      if ! release="$(node "$here/release.ts" "$MODULE_BASE_CHECKOUT" "$pin")"; then
        echo "$release"
        exit 1
      fi
      if ! [[ "$release" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
        echo "::error::modules/rerail/release.ts named no exact @neralabs/rerail version to install"
        exit 1
      fi
    fi
    source="@neralabs/rerail@$release"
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
