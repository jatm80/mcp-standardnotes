# MCP Standard Notes

MCP (Model Context Protocol) server that lets Claude interact with a Standard Notes account (read, create, edit, delete notes and tags) while preserving Standard Notes' end-to-end encryption (E2EE).

<important if="working on encryption or authentication">
NEVER reimplement a cryptographic primitive by hand (no AES, no ChaCha, no custom KDF). Primitives come exclusively from `libsodium-wrappers-sumo` (audited, Argon2id + XChaCha20-Poly1305 IETF).

What is implemented locally = only the **Standard Notes protocol 004 framing** (payload format `004:<nonce>:<ciphertext>:<aad>`, root key derivation → masterKey/serverPassword, items_key wrap/unwrap). That's parsing/serialization of a documented public format, not new cryptography.

The `@standardnotes/snjs` package and the modular `@standardnotes/{encryption,models,...}` packages were ruled out: the monolith is deprecated (Node 16 only), and the modular packages have un-propagated breaking changes (ContentType removed from common) that make them unusable externally.
</important>

## Stack

- **Language**: TypeScript (strict)
- **Runtime**: Node.js ≥ 20
- **MCP SDK**: `@modelcontextprotocol/sdk`
- **Crypto**: `libsodium-wrappers-sumo` (Argon2id + XChaCha20-Poly1305 IETF)
- **HTTP**: native `fetch` (Node 20+)
- **MCP transport**: stdio (default, local, no network exposure); opt-in Streamable HTTP (`MCP_TRANSPORT=http`, stateless, `node:http`)

## Commands

```bash
npm install            # Install dependencies
npm run build          # Compile TypeScript → dist/
npm run dev            # Watch mode (tsx)
npm run typecheck      # Type-check without emitting
npm test               # Run tests (vitest)
npm run lint           # ESLint
npm run token -- --id <name> --scopes <a,b>   # Mint an HTTP bearer token
npm run login -- --non-interactive            # Headless login (SN_PASSWORD_FILE, store env)
docker build -t mcp-standardnotes:local .     # Container image (distroless, HTTP mode)
scripts/install-helm-tools.sh .tools          # Pinned helm, helm-unittest, kubeconform (Go)
helm unittest deploy/helm/mcp-standardnotes   # Chart tests (HELM_PLUGINS=.tools/helm-plugins)
```

## Structure

```
src/
  index.ts             # MCP entry point (stdio by default, HTTP opt-in)
  server.ts            # McpServer + tool registration, transport selection
  cli/login.ts         # `npm run login` — interactive prompt, or `--non-interactive`
  cli/loginHeadless.ts # headless login: SN_PASSWORD_FILE, SN_MFA_CODE_FILE / stdin
  cli/token.ts         # `npm run token` — mint an HTTP bearer token + its hash
  http/
    config.ts          # MCP_TRANSPORT / MCP_HTTP_* / allowlist env parsing
    tokens.ts          # tokens file (sha256 only), constant-time bearer check
    scopes.ts          # scope → tool mapping, capped by the policy
    rateLimit.ts       # per-token token bucket
    server.ts          # node:http front: /mcp, /healthz, /readyz, controls, audit log
  sn/
    client.ts          # Orchestration: login/session → HTTP + protocol
    crypto.ts          # libsodium wrapper (argon2id, xchacha20poly1305)
    protocol004.ts     # SN 004 framing: root key, items_key wrap, payload enc/dec
    http.ts            # fetch wrapper: /v1/login-params, /v1/login, /v1/items/sync
    session.ts         # load/save/delete through the store selected by SN_CREDENTIAL_STORE
    store/             # CredentialStore: keychain.ts (optional keytar, dynamic import),
                       #   encryptedFile.ts (XChaCha20-Poly1305 file, 0600, atomic), index.ts
    concurrency.ts     # async Mutex (re-entrant) + SingleFlight for token refresh
    types.ts           # Note / NoteSummary / KeyParams types
  tools/notes.ts       # MCP handlers + zod schemas
  tools/tags.ts        # Tags + sync handlers + zod schemas
  security/
    redact.ts, logger.ts
deploy/helm/mcp-standardnotes/  # Helm chart: templates/, tests/ (helm-unittest), ci/ (lint/kubeconform values)
Dockerfile, .dockerignore       # distroless image, HTTP mode, encrypted-file store
scripts/install-helm-tools.sh   # pinned chart tooling for CI and local runs
.env.example
```

## Exposed MCP tools

| Tool | Description |
|------|-------------|
| `notes_list` | List notes (title + uuid, truncated content) |
| `notes_search` | Full-text search on decrypted title+content |
| `notes_get` | Fetch a note by uuid |
| `notes_create` | Create a note (title, text, tags?) |
| `notes_update` | Update an existing note |
| `notes_delete` | Delete (trash by default, purge if `permanent=true`) |
| `tags_list` / `tags_get` / `tags_create` / `tags_update` / `tags_delete` | Tag CRUD |
| `tags_attach` / `tags_detach` | Link/unlink a tag to a note |
| `sync` | Force a synchronization |

## Security requirements (non-negotiable)

<important if="adding/modifying a tool, storage, logging, or auth">
1. **Password is never logged, never stored.** The user password never appears in cleartext or hashed form in logs, files, or persistent env vars. It's only used in memory to derive the root key.
2. **Session storage**: the session/tokens are stored in the `CredentialStore` selected by `SN_CREDENTIAL_STORE`: `keychain` (default; `keytar` → macOS Keychain / Linux libsecret / Windows Credential Vault; `keytar` is an optional dependency loaded by dynamic `import()`) or `encrypted-file` (libsodium XChaCha20-Poly1305, AAD binds version + email + server URL, mode `0600`, atomic writes, key from `SN_STORE_KEY_FILE`). NEVER in a plaintext file (no `SN_SESSION_FILE`). See `docs/credential-store.md`.
3. **Transport: stdio is the default; HTTP is opt-in, requires bearer auth + tool-level authorisation, binds to loopback unless explicitly configured, and must sit behind TLS terminated upstream.** Never add any other network transport (SSE, WebSocket, unauthenticated HTTP), never terminate TLS in-process as a substitute for the upstream proxy, and never expose a tool over HTTP without a scope that grants it. See `docs/http-transport.md`.
4. **Logs**: route all output through `security/redact.ts`, which masks fields `password`, `mk`, `ak`, `pw`, `itemsKey`, `authKeyParams`, JWTs, and any string that looks like a token (≥ 32 chars base64/hex).
5. **Input validation**: every MCP tool input is validated by `zod`. Strict UUID format, max content length (10 MB).
6. **Destructive confirmation**: `notes_delete` with `permanent=true` MUST require an explicit flag on the tool arg — no silent purges.
7. **TLS cert pinning** for self-hosted servers (optional, via env `SN_CERT_FINGERPRINT`).
8. **No telemetry.** No outbound network call outside the configured SN endpoint.
9. **Dependencies**: `npm audit` must pass with no HIGH/CRITICAL vulnerabilities before any merge.
</important>

## Configuration

Via environment variables (see `.env.example`):

- `SN_SERVER_URL` — server URL (default: `https://api.standardnotes.com`)
- `SN_EMAIL` — account email (the password is prompted on first run, then the session is persisted encrypted)
- `SN_CERT_FINGERPRINT` — (optional) SHA-256 TLS cert pinning

First boot triggers an interactive login (stdin prompt outside MCP, via `npm run login`) that stores the session in the OS keychain. Subsequent runs reuse the session.

## Gotchas

- **Sync is async-heavy**: always `await client.sync()` after a CRUD operation before considering it complete.
- **Sync conflicts**: the server can produce conflicts; `notes_update` should fetch the fresh note before writing. Current code throws on conflict.
- **Legacy protocol 003**: refuse accounts not migrated to 004 with a clear error — no workaround.
- **Rate limiting**: the SN server rate-limits auth (~5/min). Don't retry in a loop on 429.
- **MCP stdio**: any `console.log` breaks the protocol. Use `console.error` for logs, or a logger that only writes to stderr. In HTTP mode stdout stays unused too.
- **HTTP mode concurrency**: one shared `SnClient` serves all requests. Every public client method runs inside the client's `Mutex` (fullSync, writes, persistence), and 401s share one refresh via `SingleFlight`. Internal helpers (`fullSync`, `pushItems`, `persistSession`) assume the lock is held: never call them from outside a public method, and never add a public method that bypasses `serialised()`. `MCP_HTTP_MAX_CONCURRENT` defaults to `4`: extra slots only queue on the client lock. Serialisation is in-process only, so **deploy exactly one replica** per account/store.
- **Refresh-token expiry**: a rejected refresh token sets `needsRelogin()` (sticky), `/readyz` goes `503 relogin_required`, and SN calls fail fast. Never add an automatic re-login or retry loop.
- **Kubernetes**: the chart is driven by helm-unittest suites; add or change a template rule test-first. Keep `replicas` at most 1, the hardened security contexts, `existingSecret`-only secrets and default-deny NetworkPolicies (standard `networking.k8s.io/v1` only, no CNI-specific CRDs). The image never ships `dump-note`. See `docs/kubernetes.md`.

## Tests

- Unit tests: redaction, zod validation, parsing of SN responses (mocked).
- Integration tests: optional, against a local self-hosted SN server (docker-compose). Never against the official production server in CI.
- **Never commit** fixtures containing real encrypted data or keys.

## References

- SNJS spec: https://github.com/standardnotes/snjs/blob/main/packages/snjs/specification.md
- Crypto whitepaper: https://standardnotes.com/help/security/encryption
- MCP SDK: https://github.com/modelcontextprotocol/typescript-sdk
