#!/usr/bin/env bash
set -euo pipefail

image=${1:?Pass the image repository}
version=${2:?Pass a stable version tag}
revision=${3:?Pass the Git revision}
amd64_digest=${4:?Pass the tested amd64 manifest digest}
arm64_digest=${5:?Pass the tested arm64 manifest digest}
version_pattern='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
digest_pattern='^sha256:[0-9a-f]{64}$'

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

[[ "$version" =~ $version_pattern ]] || fail "Invalid release tag: $version"
[[ "$revision" =~ ^[0-9a-f]{40}$ ]] || fail "Invalid Git revision: $revision"
[[ "$amd64_digest" =~ $digest_pattern && "$arm64_digest" =~ $digest_pattern ]] ||
  fail "Invalid platform manifest digest."

resolve_digest() {
  local ref=$1 output
  if output=$(docker buildx imagetools inspect --format '{{.Manifest.Digest}}' "$ref" 2>&1); then
    [[ "$output" =~ $digest_pattern ]] || fail "Invalid registry digest for $ref: $output"
    printf '%s\n' "$output"
  elif [[ "$output" != "ERROR: $ref: not found" ]]; then
    fail "$output"
  fi
}

index_children() {
  docker buildx imagetools inspect --raw "$image@$1" | jq -er --arg digest_pattern "$digest_pattern" '
    .manifests | sort_by(.platform.architecture)
    | select(map(.platform.os + "/" + .platform.architecture) == ["linux/amd64", "linux/arm64"])
    | map(.digest | select(test($digest_pattern))) | select(length == 2) | @tsv
  '
}

image_config() {
  docker buildx imagetools inspect --format '{{json .Image}}' "$image@$1"
}

check_platform() {
  local digest=$1 architecture=$2
  image_config "$digest" |
    jq -e --arg architecture "$architecture" --arg revision "$revision" --arg version "$version" '
      .os == "linux" and .architecture == $architecture
      and .config.Labels["org.opencontainers.image.revision"] == $revision
      and .config.Labels["org.opencontainers.image.version"] == $version
    ' >/dev/null || fail "The $architecture image at $digest does not match $version and $revision."
}

version_ref="$image:$version"
stable_ref="$image:stable"
digest=$(resolve_digest "$version_ref")

if [[ -n "$digest" ]]; then
  # A retry after publication can rebuild different bytes. Keep the original immutable version.
  children=$(index_children "$digest") || fail "$version_ref does not contain both release platforms."
  IFS=$'\t' read -r published_amd64 published_arm64 <<< "$children"
  check_platform "$published_amd64" amd64
  check_platform "$published_arm64" arm64
else
  check_platform "$amd64_digest" amd64
  check_platform "$arm64_digest" arm64
  docker buildx imagetools create --tag "$version_ref" "$image@$amd64_digest" "$image@$arm64_digest" >&2
  digest=$(resolve_digest "$version_ref")
  [[ -n "$digest" ]] || fail "$version_ref is missing after publication."
  children=$(index_children "$digest")
  [[ "$children" == "$amd64_digest"$'\t'"$arm64_digest" ]] ||
    fail "$version_ref does not contain the tested platform manifests."
fi

stable_digest=$(resolve_digest "$stable_ref")
if [[ -n "$stable_digest" && "$stable_digest" != "$digest" ]]; then
  stable_children=$(index_children "$stable_digest") || fail "$stable_ref does not contain both release platforms."
  stable_amd64=${stable_children%%$'\t'*}
  stable_version=$(image_config "$stable_amd64" | jq -er '.config.Labels["org.opencontainers.image.version"]')
  [[ "$stable_version" =~ $version_pattern ]] || fail "Invalid current stable version: $stable_version"
  [[ "$stable_version" != "$version" ]] || fail "$stable_ref and $version_ref disagree about the digest for $version."
  if [[ "$(printf '%s\n' "$stable_version" "$version" | LC_ALL=C sort -V | tail -n 1)" == "$stable_version" ]]; then
    printf 'Keeping stable at %s.\n' "$stable_version" >&2
    printf '%s\n' "$digest"
    exit 0
  fi
fi

if [[ "$stable_digest" != "$digest" ]]; then
  docker buildx imagetools create --tag "$stable_ref" "$image@$digest" >&2
  [[ "$(resolve_digest "$stable_ref")" == "$digest" ]] || fail "$stable_ref does not match $version_ref."
fi
printf '%s\n' "$digest"
