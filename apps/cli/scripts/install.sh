#!/usr/bin/env bash
#
# Install the Orchentra CLI from the latest GitHub release.
#
#   curl -fsSL https://raw.githubusercontent.com/Athrean/Orchentra/main/apps/cli/scripts/install.sh | bash
#
# Downloads the standalone binary for this OS/arch, verifies its SHA-256 against
# the release's checksums.txt, and installs it (plus an `otr` symlink) into
# ${ORCHENTRA_INSTALL_DIR:-$HOME/.local/bin}. On Linux the orchentra-sandbox
# helper is verified the same way and installed beside it.

set -euo pipefail

REPO="Athrean/Orchentra"
BASE_URL="https://github.com/${REPO}/releases/latest/download"
INSTALL_DIR="${ORCHENTRA_INSTALL_DIR:-${HOME}/.local/bin}"

# --- detect os / arch (same triple shape as build-binaries.sh) ---
os="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "${os}" in
  darwin) os="darwin" ;;
  linux) os="linux" ;;
  *)
    echo "orchentra: unsupported OS '${os}' (only darwin / linux)" >&2
    exit 1
    ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch="arm64" ;;
  x86_64 | amd64) arch="x64" ;;
  *)
    echo "orchentra: unsupported arch '$(uname -m)'" >&2
    exit 1
    ;;
esac
asset="orchentra-${os}-${arch}"

# --- pick a checksum tool: macOS ships shasum, not GNU sha256sum ---
if command -v sha256sum >/dev/null 2>&1; then
  sha_of() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
  sha_of() { shasum -a 256 "$1" | awk '{print $1}'; }
else
  echo "orchentra: need sha256sum or shasum to verify the download" >&2
  exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

curl -fsSL "${BASE_URL}/checksums.txt" -o "${tmp}/checksums.txt"

# --- download one asset and verify its checksum (tolerate binary-mode '*' prefix) ---
fetch() {
  local name="$1" expected actual
  echo "orchentra: downloading ${name}…"
  curl -fsSL "${BASE_URL}/${name}" -o "${tmp}/${name}"
  expected="$(awk -v a="${name}" '$2 == a || $2 == "*"a {print $1}' "${tmp}/checksums.txt" | head -n1)"
  if [[ -z "${expected}" ]]; then
    echo "orchentra: no checksum for ${name} in checksums.txt" >&2
    exit 1
  fi
  actual="$(sha_of "${tmp}/${name}")"
  if [[ "${expected}" != "${actual}" ]]; then
    echo "orchentra: checksum mismatch for ${name}" >&2
    echo "  expected ${expected}" >&2
    echo "  actual   ${actual}" >&2
    exit 1
  fi
}

fetch "${asset}"
# orchentra looks for the Linux sandbox helper beside its own binary.
helper=""
if [[ "${os}" == "linux" ]]; then
  helper="orchentra-sandbox-linux-${arch}"
  fetch "${helper}"
fi

# --- install + otr symlink ---
mkdir -p "${INSTALL_DIR}"
if [[ -n "${helper}" ]]; then
  install -m 0755 "${tmp}/${helper}" "${INSTALL_DIR}/orchentra-sandbox"
fi
install -m 0755 "${tmp}/${asset}" "${INSTALL_DIR}/orchentra"
ln -sf orchentra "${INSTALL_DIR}/otr"

echo "orchentra: installed to ${INSTALL_DIR}/orchentra (with 'otr' symlink)"

case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *) echo "orchentra: note — ${INSTALL_DIR} is not on your PATH; add it to run 'orchentra'." >&2 ;;
esac
