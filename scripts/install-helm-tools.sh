#!/usr/bin/env bash
# Installs the pinned Helm chart tooling (helm, the helm-unittest plugin and
# kubeconform) with `go install`, so every download is checked against the Go
# checksum database. Used by .github/workflows/helm.yml and for local runs.
#
# Usage: scripts/install-helm-tools.sh [DIR]   (default: .tools)
# Then:  export PATH="$DIR/bin:$PATH" HELM_PLUGINS="$DIR/helm-plugins"
#
# Needs Go >= 1.24 (newer toolchains are fetched automatically).

set -euo pipefail

HELM_VERSION=v3.22.1
HELM_UNITTEST_VERSION=v1.2.1
KUBECONFORM_VERSION=v0.8.0

DIR="$(mkdir -p "${1:-.tools}" && cd "${1:-.tools}" && pwd)"
BIN="$DIR/bin"
PLUGIN="$DIR/helm-plugins/unittest"
mkdir -p "$BIN" "$PLUGIN"

GOBIN="$BIN" go install \
  -ldflags "-X helm.sh/helm/v3/internal/version.version=${HELM_VERSION}" \
  "helm.sh/helm/v3/cmd/helm@${HELM_VERSION}"
GOBIN="$BIN" go install "github.com/yannh/kubeconform/cmd/kubeconform@${KUBECONFORM_VERSION}"

# helm-unittest's go.mod has replace directives, so `go install pkg@version`
# refuses it: download the module (checksum-verified) and build it in place.
# The plugin is laid out by hand (its install hook would download a release
# tarball instead): plugin.yaml plus the binary name it expects.
SRC="$(go mod download -json "github.com/helm-unittest/helm-unittest@${HELM_UNITTEST_VERSION}" | sed -n 's/^[[:space:]]*"Dir": "\(.*\)",$/\1/p')"
OS="$(go env GOOS)"
[ "$OS" = darwin ] && OS=macos
(cd "$SRC" && go build -trimpath -o "$PLUGIN/untt-${OS}-$(go env GOARCH)" ./cmd/helm-unittest)
install -m 0644 "$SRC/plugin.yaml" "$PLUGIN/plugin.yaml"

echo "Installed helm ${HELM_VERSION}, helm-unittest ${HELM_UNITTEST_VERSION} and kubeconform ${KUBECONFORM_VERSION} in $DIR" >&2
