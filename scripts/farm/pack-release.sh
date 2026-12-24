#!/usr/bin/env bash
# Download a published release of the detox package into a directory and check it
# against the registry's integrity hash. Prints the version on stdout.
#   scripts/farm/pack-release.sh farm 21.0.0-alpha.11   # that version
#   scripts/farm/pack-release.sh farm                   # the newest release
# The newest release is the highest x.y.z or x.y.z-<alpha|beta|rc>.N version in the
# registry (npm lists versions in semver order); dist-tags are not used.
set -euo pipefail
dir=$1
version=${2:-}
package=${FARM_PACKAGE:-@jensoft-net/detox}

if [[ -z $version ]]; then
  version=$(npm view "$package" versions --json --prefer-online |
    jq -r '[.[] | select(test("^[0-9]+\\.[0-9]+\\.[0-9]+(-(alpha|beta|rc)\\.[0-9]+)?$")) | select(. != "0.0.0")] | last // empty')
  [[ -n $version ]] || { echo "No release of $package in the registry" >&2; exit 1; }
fi

# The registry can lag behind a publish: wait up to 5 minutes.
integrity=
for attempt in $(seq 1 20); do
  integrity=$(npm view "$package@$version" dist.integrity --prefer-online 2>/dev/null || true)
  [[ -n $integrity ]] && break
  echo "Attempt $attempt: $package@$version is not in the registry yet" >&2
  sleep 15
done
[[ -n $integrity ]] || { echo "$package@$version did not appear in the registry" >&2; exit 1; }

mkdir -p "$dir"
tgz=$dir/$(npm pack "$package@$version" --pack-destination "$dir" --silent)
packed="sha512-$(openssl dgst -sha512 -binary "$tgz" | base64 -w0)"
[[ $packed == "$integrity" ]] || { echo "Integrity mismatch: registry $integrity, packed $packed" >&2; exit 1; }
echo "$package@$version: integrity verified for $tgz" >&2
echo "$version"
