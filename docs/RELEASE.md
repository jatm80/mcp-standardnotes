# Release runbook

Checklist for cutting a new version of this fork of `mcp-standardnotes`.

This fork does **not** publish to npm or to the MCP Registry: the upstream
publish workflow (`publish-mcp.yml`) and `server.json` were removed. A
release is a version bump, a changelog entry and an annotated git tag.

---

## 0. Decide the version bump

Semver:
- **patch** (`0.3.1 → 0.3.2`): bugfix, no API change.
- **minor** (`0.3.x → 0.4.0`): new MCP tool, new env var, behavior change that's backward-compatible.
- **major** (`0.x.y → 1.0.0`): breaking change.

Used below as `NEW_VERSION`.

---

## 1. Pre-release checks

Run from a clean `main`:

```bash
git checkout main
git pull --ff-only
git status                 # must be clean
gh run list --branch main --limit 1   # last CI run must be ✅
```

If the last CI on `main` is red, fix it first.

---

## 2. Bump the version

```bash
./scripts/release.sh patch   # or minor / major
```

This updates `package.json` and `package-lock.json` only. The MCP server
reports the `package.json` version to clients.

---

## 3. CHANGELOG entry

Add a new section at the top of `CHANGELOG.md`, mirroring the existing
"Keep a Changelog" format:

```markdown
## [NEW_VERSION] — YYYY-MM-DD

### Added | Changed | Fixed | Security
- One bullet per user-visible change. Focus on the "why".
```

Use `Fixed` for bugfix releases, `Security` for vuln fixes, `Added/Changed`
for features.

---

## 4. Local verification

These must all pass before tagging. The CI runs the same commands:

```bash
npm ci                        # ensures lockfile is healthy
npm run typecheck
npm run lint
npm test
npm run build
npm audit --audit-level=high  # blocker if anything HIGH/CRITICAL is left
```

Pitfalls:
- **`engines.node`**: keep `>=20`. `undici@8` requires Node `>=22.19` and
  breaks Node 20 CI — pin `undici` to `^7.x`. (See
  `memory/project_sn_cloudflare_h2.md` for context.)
- **Transitive vulns**: if `npm audit` flags HIGH severity in a transitive
  dep we don't directly control (e.g. through MCP SDK), use `overrides`
  in `package.json` rather than waiting for upstream.

---

## 5. Commit

```bash
git add package.json package-lock.json CHANGELOG.md
git commit -m "chore(release): vNEW_VERSION"
```

Don't include unrelated changes — release commits should only bump versions
and update the changelog.

---

## 6. Tag and push

```bash
git tag -a vNEW_VERSION -m "vNEW_VERSION"
git push origin main --follow-tags
```

**Use `git tag -a` (annotated), not `git tag` alone.** `--follow-tags` only
pushes annotated tags — a lightweight tag stays local. If you forgot, push
the tag explicitly: `git push origin vX.Y.Z`.
