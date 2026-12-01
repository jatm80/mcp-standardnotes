<p align="center">
  <img src="./banner@2x.png" alt="mcp-standardnotes" width="100%">
</p>

# mcp-standardnotes

[![CI](https://github.com/lozit/mcp-standardnotes/actions/workflows/ci.yml/badge.svg)](https://github.com/lozit/mcp-standardnotes/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node: ≥20](https://img.shields.io/badge/node-%E2%89%A520-brightgreen.svg)](#requirements)

**Give Claude secure read/write access to your [Standard Notes](https://standardnotes.com/) vault — end-to-end encrypted, local stdio by default, zero cloud middleman.**

Ask Claude to summarize your notes, draft new ones, organize tags, search across your vault — all while your master key stays on your machine. Works with Claude Code, Claude Desktop, and any MCP-compatible client.

> **Disclaimer.** This is an unofficial third-party integration. Not affiliated with, endorsed by, or sponsored by Standard Notes Ltd. "Standard Notes" is a trademark of Standard Notes Ltd.

## Why

- 🔒 **End-to-end encrypted.** All decryption happens locally using audited libsodium primitives (Argon2id + XChaCha20-Poly1305 IETF). Your password never leaves RAM; your master key never leaves your machine.
- 🔌 **Local stdio by default.** No network port is opened unless you opt in to the authenticated [HTTP transport](./docs/http-transport.md).
- 🔑 **OS keychain for session storage.** macOS Keychain, Linux libsecret, Windows Credential Vault — or, for headless hosts, an XChaCha20-Poly1305 encrypted file. Never plaintext files.
- ☁️ **Works with the official cloud or self-hosted** Standard Notes servers.

## Features

| Tool | What it does |
|------|---|
| `notes_list` / `notes_search` / `notes_get` | Browse and search your notes (filter by tag with `tag: "<uuid-or-title>"`) |
| `notes_create` / `notes_update` / `notes_delete` | Write notes (markdown, super, code, rich-text, task, spreadsheet, plain-text) |
| `notes_create_many` | Batch-create up to 50 notes in one sync push |
| `notes_stats` | Vault stats: counts, sizes, oldest/newest/largest note |
| `tags_list` / `tags_get` / `tags_create` / `tags_update` / `tags_delete` | Full tag CRUD |
| `tags_attach` / `tags_detach` | Link/unlink tags to notes |
| `sync` | Force a sync with the server |

`notes_create` and `notes_update` accept an optional `tags: string[]` (tag UUIDs) to link tags at write time.

## Requirements

- **Node.js ≥ 20**
- A Standard Notes account on **protocol 004** (default for any account created or upgraded since 2020)
- macOS, Linux, or Windows with a working OS keychain

## Quickstart

### 1. Install

```bash
npm install -g mcp-standardnotes
```

Or run from a clone if you prefer:

```bash
git clone https://github.com/lozit/mcp-standardnotes.git
cd mcp-standardnotes
npm install && npm run build
```

### 2. Log in once

```bash
mcp-standardnotes-login         # if installed globally
# or, from a clone:
npm run login
```

You'll be prompted for email and password. The password derives your master key in memory (Argon2id) and is never written to disk. An encrypted session is stored in your OS keychain; subsequent runs reuse it automatically. At the end of `login`, you're offered to wire the server into Claude Desktop in one step — accept it, restart Desktop, done.

### 3. Hook it up to Claude

**Claude Desktop (macOS / Windows)** — easiest path, run:

```bash
mcp-standardnotes-install
```

This writes the right entry (absolute Node + binary paths, your email from the keychain) into `~/Library/Application Support/Claude/claude_desktop_config.json` (or `%APPDATA%/Claude/claude_desktop_config.json` on Windows), backing up any existing config first. Quit Claude Desktop fully (⌘Q) and relaunch.

**Claude Code** — let the `claude` CLI do it:

```bash
mcp-standardnotes-install code   # prints the exact `claude mcp add` command
```

Or add to `~/.claude.json` / `.mcp.json` manually:

```json
{
  "mcpServers": {
    "mcp-standardnotes": {
      "type": "stdio",
      "command": "mcp-standardnotes",
      "env": { "SN_EMAIL": "you@example.com" }
    }
  }
}
```

Then `/mcp` to reconnect.

**Any other MCP client** — run `node dist/index.js` with `SN_EMAIL` set in the environment. Transport is stdio.

**Self-hosting Standard Notes?** See [docs/self-hosted.md](./docs/self-hosted.md) for the docker-compose recipe and how to pin your TLS certificate.

**Want a remote agent (Hermes, n8n, Claude Code on another machine) to use your vault?** See [HTTP mode](#http-mode) below.

## HTTP mode

`MCP_TRANSPORT=http` serves the same tools over MCP **Streamable HTTP** (stateless, `POST /mcp`, plus `/healthz` and `/readyz`). It is opt-in, and stdio stays the default.

```bash
# One token per client, with only the scopes it needs. The token is shown once;
# put the printed JSON entry into a JSON array in your tokens file.
mcp-standardnotes-token --id n8n --scopes notes:read,tags:read

MCP_TRANSPORT=http MCP_AUTH_TOKENS_FILE=./tokens.json SN_EMAIL=you@example.com mcp-standardnotes
# then, from Claude Code:
claude mcp add --transport http standardnotes https://notes.example.com/mcp --header "Authorization: Bearer <token>"
```

- Every request needs `Authorization: Bearer <token>`. Only SHA-256 hashes of tokens are stored.
- Scopes (`notes:read`, `notes:write`, `notes:delete`, `notes:purge`, `tags:read`, `tags:write`, `tags:delete`, `sync`) decide which tools a client sees and can call. The `SN_*` policy flags still cap every token.
- Binds to `127.0.0.1` by default. **The process does not speak TLS**: terminate TLS upstream (Ingress, reverse proxy, tunnel) before exposing it.
- Host/Origin allowlists, body-size, per-token rate and concurrency limits apply, and each request is audit-logged without arguments or results.
- The server only resumes a stored session: run `mcp-standardnotes-login` first with the same store settings. For containers use `SN_CREDENTIAL_STORE=encrypted-file` and `mcp-standardnotes-login --non-interactive` ([docs/credential-store.md](./docs/credential-store.md)).
- Standard Notes work is serialised inside the process (one sync/write at a time, single-flight token refresh). **Run exactly one replica** per account.

| Variable | Default | Description |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | `http` enables HTTP mode. |
| `MCP_AUTH_TOKENS_FILE` | *required in http mode* | JSON array of `{ id, sha256, scopes }` entries. |
| `MCP_HTTP_HOST` | `127.0.0.1` | Bind address. A warning is logged for non-loopback addresses. |
| `MCP_HTTP_PORT` | `8080` | Bind port. |
| `MCP_ALLOWED_HOSTS` | loopback at the bound port | Accepted `Host` headers (`host` or `host:port`). |
| `MCP_ALLOWED_ORIGINS` | *none* | Accepted `Origin` values. Requests without `Origin` are allowed. |
| `MCP_HTTP_MAX_BODY_BYTES` | `12582912` | Request body cap (12 MiB). |
| `MCP_RATE_LIMIT_PER_MIN` | `120` | Requests per minute per token. |
| `MCP_HTTP_MAX_CONCURRENT` | `4` | Maximum in-flight `/mcp` requests; more get `503`. SN work is serialised in the client regardless, so extra slots just queue. |

Client setup for Claude Code, n8n and Hermes, the scope table, status codes and the threat model: [docs/http-transport.md](./docs/http-transport.md).

### Kubernetes

A distroless container image (`ghcr.io/jatm80/mcp-standardnotes`, signed with cosign, with SBOM and provenance attestations) and a hardened Helm chart (`deploy/helm/mcp-standardnotes`) run HTTP mode with the encrypted-file store on a PVC: one replica, non-root, read-only root filesystem, secrets from an existing Secret, optional Ingress or Gateway API `HTTPRoute` (only `/mcp` routed, TLS required), default-deny NetworkPolicies, and login through `kubectl exec` or an optional one-shot Job.

```bash
helm upgrade --install mcp-standardnotes deploy/helm/mcp-standardnotes -n mcp -f values.yaml
kubectl -n mcp exec -it deploy/mcp-standardnotes -- /nodejs/bin/node dist/cli/login.js
kubectl -n mcp rollout restart deploy/mcp-standardnotes
```

Secrets, values, exposure, Calico egress rules and upgrades: [docs/kubernetes.md](./docs/kubernetes.md).

## Configuration

| Variable | Default | Description |
|---|---|---|
| `SN_EMAIL` | *required* | Your SN account email. Must match what you used with `npm run login`. |
| `SN_SERVER_URL` | `https://api.standardnotes.com` | Sync server URL. Change for self-hosted instances. Must be `https://`, with no credentials, query or fragment. A stored session only resumes against the same URL; otherwise run login again. |
| `SN_ALLOWED_HOSTS` | `api.standardnotes.com` | Comma-separated hosts (`host` or `host:port`) that `SN_SERVER_URL` may point at. Self-hosted users add their host here. Setting it replaces the default. |
| `SN_ALLOW_INSECURE_LOCALHOST` | `false` | `true` accepts `http://` for a loopback host (`localhost`, `127.0.0.0/8`, `[::1]`) that is also in `SN_ALLOWED_HOSTS`. For local self-hosted testing only. |
| `SN_CREDENTIAL_STORE` | `keychain` | Where the session is stored: `keychain` (OS keychain via the optional `keytar` module) or `encrypted-file`. See [docs/credential-store.md](./docs/credential-store.md). |
| `SN_STORE_FILE` | *required for `encrypted-file`* | Path of the encrypted session file (mode `0600`). |
| `SN_STORE_KEY_FILE` | *required for `encrypted-file`* | File with the 32-byte key (raw, base64 or hex), e.g. `openssl rand -base64 32`. |
| `SN_STORE_OLD_KEY_FILE` | *unset* | Previous key during a rotation; the session is re-encrypted with the new key on load. |
| `SN_PASSWORD_FILE` | *unset* | `mcp-standardnotes-login --non-interactive` only: file holding the account password. Never read by the server. |
| `SN_MFA_CODE_FILE` | *unset* | `--non-interactive` login only: file holding the 2FA code (otherwise read from stdin if the server asks). |
| `KEYCHAIN_SERVICE` | `mcp-standardnotes` | Override the keychain service name (useful for multiple accounts). |
| `SN_CERT_FINGERPRINT` | *unset* | SHA-256 TLS cert pin(s) for self-hosted servers (64 hex chars each, colons optional). Comma-separate several pins so a certificate rotation can overlap. Hostname verification still applies. See [docs/self-hosted.md](./docs/self-hosted.md). |
| `SN_READ_ONLY` | `false` | `true` registers only the read tools (`notes_list`, `notes_stats`, `notes_search`, `notes_get`, `tags_list`, `tags_get`, `sync`). Write handlers also refuse. |
| `SN_ALLOW_PERMANENT_DELETE` | `false` | `true` allows `notes_delete` with `permanent: true`. Otherwise purges are refused, and notes can only be moved to the trash. |
| `SN_ALLOW_TAG_DELETE` | `true` | `false` removes `tags_delete` (tags have no trash, so deletion is permanent). |
| `SN_HIDE_PROTECTED` | `false` | `true` drops protected notes from `notes_list` / `notes_search` instead of showing them masked as `[Protected]`. |

Boolean flags accept `true`/`false` (also `1`/`0`, `yes`/`no`). Any other value is a startup error, so a typo cannot silently switch a guard off.

## Security at a glance

- Password in RAM only during key derivation. Never logged, never stored.
- Session + master key hex → OS keychain, or a libsodium XChaCha20-Poly1305 encrypted `0600` file for headless use. Never plaintext files.
- stdio by default. HTTP is opt-in, requires bearer auth plus per-tool scopes, binds to loopback unless configured otherwise, and must sit behind TLS terminated upstream.
- All logs go to stderr, routed through a redactor that masks passwords, keys, session tokens, JWTs, `Bearer` credentials, encrypted payloads, token-like strings and the local part of email addresses (UUIDs are kept).
- HTTPS only, with a host allowlist. Redirects from the server are refused, never followed.
- Protected notes are never read, searched, linked or described in stats. Permanent purges are opt-in (`SN_ALLOW_PERMANENT_DELETE`), and `SN_READ_ONLY` disables every write.
- All tool inputs validated by zod.
- `npm audit` HIGH/CRITICAL is a merge blocker in CI.
- Only the protocol 004 *framing* is implemented locally; all cryptographic primitives come from `libsodium-wrappers-sumo`.

Full threat model and deep-dive: [docs/protocol-004.md](./docs/protocol-004.md).
Security policy, vulnerability reporting, and dependency-advisory notes: [SECURITY.md](./SECURITY.md).

## Troubleshooting

Common issues and fixes: [docs/troubleshooting.md](./docs/troubleshooting.md).

## Logout

```bash
SN_EMAIL=you@example.com mcp-standardnotes-logout
# or, from a clone:
SN_EMAIL=you@example.com npm run logout
```

## Roadmap

Upcoming work tracked in [ROADMAP.md](./ROADMAP.md).

## Contributing

Contributions welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup, tests, and PR checklist.

## License

[MIT](./LICENSE) — use it, fork it, ship it.

## Credits

- [Standard Notes](https://standardnotes.com/) for the encryption design and public API.
- [Model Context Protocol](https://modelcontextprotocol.io) and [Anthropic](https://www.anthropic.com) for the MCP SDK.
- [libsodium](https://doc.libsodium.org/) by Frank Denis, exposed via [libsodium-wrappers-sumo](https://github.com/jedisct1/libsodium.js).
