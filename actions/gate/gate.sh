#!/usr/bin/env bash
# Reads one chainoftrust verdict and decides pass or fail. A single GET against
# the free read API: this script never POSTs, never retries and never starts an
# analysis, because every submission costs the site's operator real money.
set -euo pipefail

target="${COT_TARGET:?COT_TARGET is required (owner/name)}"
sha="${COT_SHA:-}"
pkg="${COT_PKG:-}"
fail_on="${COT_FAIL_ON:-do-not-install}"
allow_unanalysed="${COT_ALLOW_UNANALYSED:-false}"
fail_on_outdated="${COT_FAIL_ON_OUTDATED:-false}"
base="${COT_API_BASE:-https://chainoftrust.dev}"
base="${base%/}"

case "$fail_on" in
  do-not-install | warnings) ;;
  *) echo "::error::fail-on must be 'do-not-install' or 'warnings', got '$fail_on'"; exit 2 ;;
esac

if [[ ! "$target" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "::error::target must look like owner/name, got '$target'"
  exit 2
fi
if [[ -n "$sha" && ! "$sha" =~ ^[0-9a-fA-F]{7,64}$ ]]; then
  echo "::error::sha must be a hexadecimal commit id, got '$sha'"
  exit 2
fi

path="/api/v1/verdict/github/${target}"
[[ -n "$sha" ]] && path="${path}/${sha}"
url="${base}${path}"
if [[ -n "$pkg" ]]; then
  # A pkg qualifier only applies to a commit-pinned report.
  encoded="$(jq -rn --arg v "$pkg" '$v|@uri')"
  url="${url}?pkg=${encoded}"
fi
report_url="${base}/r/github/${target}"
[[ -n "$sha" ]] && report_url="${report_url}/${sha}"

body="$(mktemp)"
trap 'rm -f "$body"' EXIT
status="$(curl -sS -o "$body" -w '%{http_code}' --max-time 30 \
  -H 'Accept: application/json' \
  -H 'User-Agent: chainoftrust-gate-action' "$url")" || {
  echo "::error::Could not reach ${base}; the verdict for ${target} could not be read."
  exit 1
}

out() { [[ -n "${GITHUB_OUTPUT:-}" ]] && echo "$1=$2" >>"$GITHUB_OUTPUT" || true; }
out report-url "$report_url"

if [[ "$status" == "404" ]]; then
  out verdict unanalysed
  if [[ "$allow_unanalysed" == "true" ]]; then
    echo "::warning::No chainoftrust report exists for ${target} yet (allowed). It is not a clean result."
    exit 0
  fi
  echo "::error::No chainoftrust report exists for ${target}. Unanalysed is not clean. A person can submit it once at ${base}/ ; this action never submits."
  exit 1
fi
if [[ "$status" != "200" ]]; then
  echo "::error::chainoftrust answered HTTP ${status} for ${target}; the verdict could not be read."
  exit 1
fi

verdict="$(jq -r '.verdict // empty' "$body")"
outdated="$(jq -r '.outdated // empty' "$body")"
count="$(jq -r '(.findings // []) | length' "$body")"
if [[ -z "$verdict" ]]; then
  echo "::error::The response for ${target} carried no verdict."
  exit 1
fi
out verdict "$verdict"
out outdated "${outdated:-}"

echo "chainoftrust: ${target} is '${verdict}' with ${count} finding(s). Report: ${report_url}"
if [[ -n "$outdated" ]]; then
  echo "::warning::This report is outdated (${outdated}); its findings may not match the current checks."
fi

fail=false
case "$verdict" in
  do-not-install) fail=true ;;
  warnings) [[ "$fail_on" == "warnings" ]] && fail=true ;;
  clean) ;;
  *) echo "::error::Unknown verdict '${verdict}'."; exit 1 ;;
esac
if [[ "$fail" == "true" ]]; then
  echo "::error::${target} is '${verdict}', at or below the threshold '${fail_on}'. See ${report_url}"
  exit 1
fi
if [[ -n "$outdated" && "$fail_on_outdated" == "true" ]]; then
  echo "::error::The report for ${target} is outdated (${outdated}) and fail-on-outdated is set."
  exit 1
fi
