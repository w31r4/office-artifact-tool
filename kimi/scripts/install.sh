#!/usr/bin/env bash
# Install a verified local presentation-artifact-tool archive.

set -euo pipefail

fail() {
  printf 'install: %s\n' "$1" >&2
  exit 1
}

usage() {
  printf 'usage: install.sh <archive.tar.gz>\n' >&2
  exit 2
}

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    fail "no SHA-256 tool is available"
  fi
}

size_of() {
  if stat -f%z "$1" >/dev/null 2>&1; then
    stat -f%z "$1"
  else
    stat -c%s "$1"
  fi
}

mode_of() {
  if stat -f%Lp "$1" >/dev/null 2>&1; then
    stat -f%Lp "$1"
  else
    stat -c%a "$1"
  fi
}

sidecar_value() {
  awk -F= -v key="$1" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$2"
}

ensure_replaceable_link() {
  local link="$1"
  if { [ -e "$link" ] || [ -L "$link" ]; } && [ ! -L "$link" ]; then
    fail "refusing to replace non-symlink path: $link"
  fi
}

atomic_symlink() {
  local target="$1" link="$2" tmp
  ensure_replaceable_link "$link"
  tmp="${link}.tmp.$$"
  rm -f "$tmp"
  ln -s "$target" "$tmp"
  mv -f "$tmp" "$link"
}

verify_runtime() {
  local runtime_root="$1" inventory="$2" scratch="$3"
  local expected="$scratch/expected" actual="$scratch/actual"
  local hash bytes mode relative file actual_hash actual_bytes actual_mode

  [ -d "$runtime_root" ] && [ ! -L "$runtime_root" ] || fail "runtime root is not a real directory"
  [ -f "$inventory" ] && [ ! -L "$inventory" ] || fail "runtime verification inventory is missing"
  [ -f "$runtime_root/runtime-manifest.json" ] && [ ! -L "$runtime_root/runtime-manifest.json" ] || fail "runtime manifest is missing"
  [ -x "$runtime_root/presentation-artifact-engine" ] && [ ! -L "$runtime_root/presentation-artifact-engine" ] || fail "runtime engine is missing or not executable"
  [ -f "$runtime_root/fonts/fonts.json" ] && [ ! -L "$runtime_root/fonts/fonts.json" ] || fail "runtime font index is missing"

  if [ -n "$(find "$runtime_root" -type l -print -quit)" ]; then
    fail "runtime contains a symlink"
  fi
  if [ -n "$(find "$runtime_root" ! -type d ! -type f -print -quit)" ]; then
    fail "runtime contains a special file"
  fi

  : >"$expected"
  while IFS=$'\t' read -r hash bytes mode relative; do
    [ -n "$hash" ] || continue
    case "$hash" in *[!a-f0-9]*|'') fail "invalid hash in runtime inventory" ;; esac
    [ "${#hash}" -eq 64 ] || fail "invalid hash length in runtime inventory"
    case "$bytes" in *[!0-9]*|'') fail "invalid byte count in runtime inventory" ;; esac
    case "$mode" in 0[0-7][0-7][0-7]|0[0-7][0-7][0-7][0-7]) ;; *) fail "invalid mode in runtime inventory" ;; esac
    case "$relative" in
      ''|/*|.|..|../*|*/../*|*/..|./*|*/./*|*/.|*\\*) fail "unsafe runtime inventory path: $relative" ;;
    esac
    file="$runtime_root/$relative"
    [ -f "$file" ] && [ ! -L "$file" ] || fail "missing regular runtime file: $relative"
    actual_bytes=$(size_of "$file")
    [ "$actual_bytes" = "$bytes" ] || fail "runtime size mismatch: $relative"
    actual_hash=$(sha256_of "$file")
    [ "$actual_hash" = "$hash" ] || fail "runtime SHA-256 mismatch: $relative"
    actual_mode=$(mode_of "$file")
    [ "$actual_mode" = "${mode#0}" ] || fail "runtime mode mismatch: $relative"
    printf '%s\n' "$relative" >>"$expected"
  done <"$inventory"

  : >"$actual"
  while IFS= read -r file; do
    relative=${file#"$runtime_root"/}
    printf '%s\n' "$relative" >>"$actual"
  done < <(find "$runtime_root" -type f -print)

  LC_ALL=C sort -o "$expected" "$expected"
  LC_ALL=C sort -o "$actual" "$actual"
  cmp -s "$expected" "$actual" || fail "runtime has missing or unexpected files"
}

[ "$#" -eq 1 ] || usage
[ "$(uname -s)" = "Darwin" ] || fail "only darwin-arm64 is supported"
[ "$(uname -m)" = "arm64" ] || fail "only darwin-arm64 is supported"

ARCHIVE="$1"
[ -f "$ARCHIVE" ] && [ ! -L "$ARCHIVE" ] || fail "archive must be a regular non-symlink file: $ARCHIVE"
SIDECAR="${ARCHIVE}.sidecar"
[ -f "$SIDECAR" ] && [ ! -L "$SIDECAR" ] || fail "sidecar not found or not regular: $SIDECAR"

EXPECTED_NAME=$(sidecar_value name "$SIDECAR")
EXPECTED_SHA=$(sidecar_value sha256 "$SIDECAR")
EXPECTED_BYTES=$(sidecar_value bytes "$SIDECAR")
VERSION=$(sidecar_value version "$SIDECAR")
PLATFORM=$(sidecar_value platform "$SIDECAR")

[ "$EXPECTED_NAME" = "$(basename "$ARCHIVE")" ] || fail "sidecar archive name mismatch"
[ "$PLATFORM" = "darwin-arm64" ] || fail "unsupported sidecar platform: $PLATFORM"
case "$VERSION" in ''|.|..|*[!A-Za-z0-9._-]*) fail "unsafe version in sidecar: $VERSION" ;; esac
case "$EXPECTED_SHA" in *[!a-f0-9]*|'') fail "invalid sidecar SHA-256" ;; esac
[ "${#EXPECTED_SHA}" -eq 64 ] || fail "invalid sidecar SHA-256 length"
case "$EXPECTED_BYTES" in *[!0-9]*|'') fail "invalid sidecar byte count" ;; esac

ACTUAL_BYTES=$(size_of "$ARCHIVE")
[ "$ACTUAL_BYTES" = "$EXPECTED_BYTES" ] || fail "archive size mismatch"
ACTUAL_SHA=$(sha256_of "$ARCHIVE")
[ "$ACTUAL_SHA" = "$EXPECTED_SHA" ] || fail "archive sha256 mismatch"

EXPECTED_TOP="presentation-artifact-tool-$VERSION"
while IFS= read -r entry; do
  [ -n "$entry" ] || continue
  case "$entry" in
    /*|..|../*|*/../*|*/..) fail "archive contains a path traversal or absolute entry: $entry" ;;
  esac
  case "${entry%/}" in
    "$EXPECTED_TOP"|"$EXPECTED_TOP"/*) ;;
    *) fail "archive entry is outside the expected top-level directory: $entry" ;;
  esac
done < <(tar -tf "$ARCHIVE")

while IFS= read -r line; do
  [ -n "$line" ] || continue
  case "${line:0:1}" in
    -|d) ;;
    l) fail "archive contains a symlink entry" ;;
    h) fail "archive contains a hardlink entry" ;;
    b|c|p|s) fail "archive contains a special-file entry" ;;
    *) fail "archive contains a non-regular entry" ;;
  esac
done < <(tar -tvf "$ARCHIVE")

HOME_DIR="${PRESENTATION_ARTIFACT_HOME:-$HOME/.presentation-artifact-tool}"
BIN_DIR="${PRESENTATION_ARTIFACT_BIN_DIR:-$HOME/.local/bin}"
VERSIONS_DIR="$HOME_DIR/versions"
TARGET="$VERSIONS_DIR/$VERSION"
CURRENT_LINK="$HOME_DIR/current"
BIN_LINK="$BIN_DIR/presentation-artifact-tool"

mkdir -p "$VERSIONS_DIR" "$BIN_DIR"
ensure_replaceable_link "$CURRENT_LINK"
ensure_replaceable_link "$BIN_LINK"

STAGING=$(mktemp -d "$VERSIONS_DIR/.staging.XXXXXX")
BACKUP=""
COMMITTED=0
TARGET_WRITTEN=0
VERIFY_INSTALLED=""
cleanup() {
  rm -rf "$STAGING"
  if [ -n "$VERIFY_INSTALLED" ]; then
    rm -rf "$VERIFY_INSTALLED"
  fi
  if [ "$COMMITTED" -ne 1 ]; then
    if [ "$TARGET_WRITTEN" -eq 1 ]; then
      rm -rf "$TARGET"
    fi
    if [ -n "$BACKUP" ] && { [ -e "$BACKUP" ] || [ -L "$BACKUP" ]; }; then
      mv "$BACKUP" "$TARGET" || true
    fi
  elif [ -n "$BACKUP" ]; then
    rm -rf "$BACKUP"
  fi
}
trap cleanup EXIT HUP INT TERM

tar -xf "$ARCHIVE" -C "$STAGING"
EXTRACTED="$STAGING/$EXPECTED_TOP"
[ -d "$EXTRACTED" ] && [ ! -L "$EXTRACTED" ] || fail "archive did not produce the expected top-level directory"
[ "$(cat "$EXTRACTED/VERSION" 2>/dev/null || true)" = "$VERSION" ] || fail "archive VERSION mismatch"

RUNTIME_DIR="$EXTRACTED/runtime/darwin-arm64"
INVENTORY="$EXTRACTED/runtime-files.tsv"
VERIFY_SCRATCH="$STAGING/.verify-stage"
mkdir -p "$VERIFY_SCRATCH"
verify_runtime "$RUNTIME_DIR" "$INVENTORY" "$VERIFY_SCRATCH"
if command -v node >/dev/null 2>&1; then
  node "$EXTRACTED/scripts/verify-install.mjs" "$RUNTIME_DIR" || fail "Node runtime verification failed"
fi

if [ -e "$TARGET" ] || [ -L "$TARGET" ]; then
  [ -d "$TARGET" ] && [ ! -L "$TARGET" ] || fail "existing version target is not a real directory"
  BACKUP="$VERSIONS_DIR/.backup.$VERSION.$$"
  [ ! -e "$BACKUP" ] && [ ! -L "$BACKUP" ] || fail "backup path already exists"
  mv "$TARGET" "$BACKUP"
fi
mv "$EXTRACTED" "$TARGET"
TARGET_WRITTEN=1

VERIFY_INSTALLED=$(mktemp -d "$VERSIONS_DIR/.verify-installed.XXXXXX")
verify_runtime "$TARGET/runtime/darwin-arm64" "$TARGET/runtime-files.tsv" "$VERIFY_INSTALLED"
rm -rf "$VERIFY_INSTALLED"
if command -v node >/dev/null 2>&1; then
  node "$TARGET/scripts/verify-install.mjs" "$TARGET/runtime/darwin-arm64" || fail "installed Node runtime verification failed"
fi

atomic_symlink "$TARGET" "$CURRENT_LINK"
atomic_symlink "$CURRENT_LINK/bin/presentation-artifact-tool" "$BIN_LINK"
COMMITTED=1

printf 'installed presentation-artifact-tool %s\n' "$VERSION"
printf '  versioned install: %s\n' "$TARGET"
printf '  current:           %s -> %s\n' "$CURRENT_LINK" "$TARGET"
printf '  launcher:          %s\n' "$BIN_LINK"
