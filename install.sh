#!/usr/bin/env sh
# QuotaWarden installer
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/juanbeniteza/quotawarden/main/install.sh | sh
#   sh install.sh [--dir ~/.local/bin] [--version v0.5.0] [--from-source] [--uninstall]

set -eu

REPO="juanbeniteza/quotawarden"
INSTALL_DIR="${QUOTAWARDEN_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="latest"
FROM_SOURCE=0
UNINSTALL=0
LOCAL_SOURCE=""

usage() {
  cat <<EOF
QuotaWarden installer

Options:
  --dir <path>         Install directory (default: \$QUOTAWARDEN_INSTALL_DIR or ~/.local/bin)
  --version <tag>      Install a specific release tag (e.g. v0.5.0; default: latest)
  --from-source        Build from GitHub source tarball instead of downloading release asset
  --source-dir <path>  Build from an existing local checkout directory
  --uninstall          Remove the installed quotawarden binary
  -h, --help           Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      INSTALL_DIR="$2"
      shift 2
      ;;
    --version)
      VERSION="$2"
      shift 2
      ;;
    --from-source)
      FROM_SOURCE=1
      shift
      ;;
    --source-dir)
      LOCAL_SOURCE="$2"
      FROM_SOURCE=1
      shift 2
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

TARGET_BIN="$INSTALL_DIR/quotawarden"

if [ "$UNINSTALL" -eq 1 ]; then
  if [ -f "$TARGET_BIN" ]; then
    rm -f "$TARGET_BIN"
    echo "Removed $TARGET_BIN"
  else
    echo "quotawarden not found at $TARGET_BIN"
  fi
  exit 0
fi

# Verify Node.js >= 22.5.0 (required for built-in node:sqlite)
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22.5.0 is required but 'node' was not found in PATH." >&2
  echo "Install Node.js 22+ from https://nodejs.org/ and re-run this script." >&2
  exit 1
fi

NODE_VER="$(node -v | sed 's/^v//')"
NODE_MAJOR="$(printf '%s' "$NODE_VER" | cut -d. -f1)"
NODE_MINOR="$(printf '%s' "$NODE_VER" | cut -d. -f2)"

if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 5 ]; }; then
  echo "Error: Node.js >= 22.5.0 is required for built-in node:sqlite (found v$NODE_VER)." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

install_binary() {
  src_file="$1"
  mkdir -p "$INSTALL_DIR"
  cp "$src_file" "$TARGET_BIN.tmp"
  chmod 0755 "$TARGET_BIN.tmp"
  mv "$TARGET_BIN.tmp" "$TARGET_BIN"
  echo "Installed quotawarden to $TARGET_BIN"
}

verify_checksum() {
  file="$1"
  sums="$2"
  expected="$(awk '/quotawarden\.mjs$/ { print $1; exit }' "$sums" || true)"
  if [ -z "$expected" ]; then
    return 0
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{ print $1 }')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{ print $1 }')"
  else
    return 0
  fi
  if [ "$expected" != "$actual" ]; then
    echo "Error: SHA-256 checksum mismatch for quotawarden.mjs!" >&2
    exit 1
  fi
  echo "Verified SHA-256 checksum."
}

try_download_release() {
  if ! command -v curl >/dev/null 2>&1; then
    return 1
  fi

  if [ "$VERSION" = "latest" ]; then
    BASE_URL="https://github.com/$REPO/releases/latest/download"
  else
    BASE_URL="https://github.com/$REPO/releases/download/$VERSION"
  fi

  echo "Checking GitHub release ($VERSION)..."
  if curl -fsSL "$BASE_URL/quotawarden.mjs" -o "$TMP_DIR/quotawarden.mjs" 2>/dev/null; then
    if curl -fsSL "$BASE_URL/checksums.txt" -o "$TMP_DIR/checksums.txt" 2>/dev/null; then
      verify_checksum "$TMP_DIR/quotawarden.mjs" "$TMP_DIR/checksums.txt"
    fi
    install_binary "$TMP_DIR/quotawarden.mjs"
    return 0
  fi
  return 1
}

build_from_source() {
  if [ -n "$LOCAL_SOURCE" ]; then
    SRC_DIR="$LOCAL_SOURCE"
    echo "Building quotawarden from local directory $SRC_DIR..."
  else
    if ! command -v curl >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then
      echo "Error: curl and tar are required to download source." >&2
      exit 1
    fi
    REF="$VERSION"
    if [ "$REF" = "latest" ]; then
      REF="main"
    fi
    TAR_URL="https://github.com/$REPO/archive/$REF.tar.gz"
    echo "Downloading source archive ($REF)..."
    curl -fsSL "$TAR_URL" -o "$TMP_DIR/src.tar.gz"
    mkdir -p "$TMP_DIR/src"
    tar -xzf "$TMP_DIR/src.tar.gz" -C "$TMP_DIR/src" --strip-components=1
    SRC_DIR="$TMP_DIR/src"
  fi

  if command -v pnpm >/dev/null 2>&1; then
    PNPM_BIN="pnpm"
  elif command -v corepack >/dev/null 2>&1; then
    corepack enable >/dev/null 2>&1 || true
    PNPM_BIN="pnpm"
  else
    echo "Error: pnpm is required to build from source (install via 'corepack enable' or 'npm i -g pnpm')." >&2
    exit 1
  fi

  (
    cd "$SRC_DIR"
    "$PNPM_BIN" install --frozen-lockfile >/dev/null
    "$PNPM_BIN" build >/dev/null
  )
  install_binary "$SRC_DIR/packages/cli/dist/cli.js"
}

if [ "$FROM_SOURCE" -eq 0 ]; then
  if ! try_download_release; then
    echo "No prebuilt release asset found for '$VERSION'; falling back to building from source..."
    build_from_source
  fi
else
  build_from_source
fi

# Verify installed binary runs cleanly
INSTALLED_VER="$("$TARGET_BIN" --version)"
echo "quotawarden v$INSTALLED_VER is ready!"

case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *)
    echo ""
    echo "Note: $INSTALL_DIR is not in your PATH. Add it to your shell profile (~/.zshrc or ~/.bashrc):"
    echo "  export PATH=\"$INSTALL_DIR:\$PATH\""
    ;;
esac

echo ""
echo "Next steps:"
echo "  quotawarden init"
echo "  quotawarden spend week --by model"
echo "  quotawarden hook install"
