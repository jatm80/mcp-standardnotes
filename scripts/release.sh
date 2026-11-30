#!/usr/bin/env bash
# Bump package.json (+ lockfile), puis rappelle les étapes suivantes.
# Usage: ./scripts/release.sh {patch|minor|major}
#
# Ce script ne commit rien et ne pousse rien : il se contente de bumper la
# version et d'afficher les commandes à lancer ensuite (édition CHANGELOG,
# commit, tag, push). Ce fork ne publie ni sur npm ni sur le MCP Registry.

set -euo pipefail

BUMP="${1:-}"
case "$BUMP" in
  patch|minor|major) ;;
  *)
    echo "Usage: $0 {patch|minor|major}" >&2
    exit 1
    ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [ -n "$(git status --porcelain package.json package-lock.json)" ]; then
  echo "package.json ou package-lock.json ont déjà des modifications non committées. Abort." >&2
  exit 1
fi

OLD_VERSION=$(node -p "require('./package.json').version")
NEW_VERSION=$(npm version "$BUMP" --no-git-tag-version | sed 's/^v//')

echo ""
echo "✓ Bumped $OLD_VERSION → $NEW_VERSION"
echo "  - package.json"
echo "  - package-lock.json"
echo ""
echo "Next steps:"
echo "  1. Edit CHANGELOG.md — add a [$NEW_VERSION] — $(date +%Y-%m-%d) section"
echo "  2. git add package.json package-lock.json CHANGELOG.md"
echo "  3. git commit -m \"v$NEW_VERSION: <summary>\""
echo "  4. git tag -a v$NEW_VERSION -m v$NEW_VERSION"
echo "  5. git push && git push --tags"
