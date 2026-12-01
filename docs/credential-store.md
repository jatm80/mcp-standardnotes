# Credential storage, headless login and concurrency

The server keeps one Standard Notes session per account: the access and
refresh tokens, the hex-encoded root master key (needed to decrypt the vault on
resume) and the last sync token. The password is never stored; it only exists
in memory while the root key is derived at login.

Where that session lives is chosen with `SN_CREDENTIAL_STORE`.

## Stores

| `SN_CREDENTIAL_STORE` | Where | When to use |
|---|---|---|
| `keychain` (default) | OS keychain via `keytar` (macOS Keychain, Linux libsecret, Windows Credential Vault) | Desktop / laptop use. Unchanged from earlier releases. |
| `encrypted-file` | One encrypted file at `SN_STORE_FILE` | Headless hosts and containers, where there is no keychain or D-Bus. |

There is no plaintext session file option.

### `keychain`

`keytar` is an **optional** dependency. It is loaded only when this store is
used. If it is missing (for example `npm ci --omit=optional`, or no libsecret
on Linux), every session operation fails with an error that names the
`encrypted-file` store as the alternative.

`KEYCHAIN_SERVICE` (default `mcp-standardnotes`) still sets the keychain
service name.

### `encrypted-file`

| Variable | Required | Description |
|---|---|---|
| `SN_STORE_FILE` | yes | Path of the encrypted session file, e.g. `/data/session.enc` on a persistent volume. |
| `SN_STORE_KEY_FILE` | yes | File holding the 32-byte encryption key: raw bytes, base64 or hex. In Kubernetes, mount it from a Secret. |
| `SN_STORE_OLD_KEY_FILE` | no | Previous key, only during a key rotation (see below). |

Generate a key once and keep it outside the data volume:

```bash
openssl rand -base64 32 > store.key
chmod 600 store.key
```

How the file is protected:

- The session JSON is encrypted with libsodium
  `crypto_aead_xchacha20poly1305_ietf` (random 24-byte nonce per write). No
  other primitive is used.
- The file is a versioned envelope `{ "v": 1, "nonce": "…", "ct": "…" }`. The
  email and server URL are not in it in clear text.
- The AEAD additional data binds the format version, the account email and the
  configured `SN_SERVER_URL`. A file copied to another account or deployment,
  or edited in any way, fails to decrypt. That is reported as "re-login
  required": the session is never used, but in HTTP mode the server stays up
  (`/readyz` 503 `relogin_required`) so a new login can overwrite the file.
- Writes are atomic: an exclusive `0600` temp file in the same directory,
  `fsync`, `rename`, then `fsync` of the directory. A crash leaves the old or
  the new session, never a torn file.
- Loading refuses a symlink, a non-regular file, or a file readable or
  writable by group or others (anything wider than `0600`).
- The file holds one session. `SN_EMAIL` must match the account it was written
  for.

#### Rotating the key

1. Generate a new key file.
2. Restart (or run any command that loads the session) with
   `SN_STORE_KEY_FILE` pointing at the new key and `SN_STORE_OLD_KEY_FILE` at
   the old one. The session is decrypted with the old key and immediately
   re-encrypted with the new one.
3. Remove `SN_STORE_OLD_KEY_FILE` and delete the old key.

## Logging in

Interactive login works with either store:

```bash
mcp-standardnotes-login            # prompts for email, password and 2FA code
```

### Headless login (`--non-interactive`)

```bash
SN_EMAIL=you@example.com \
SN_PASSWORD_FILE=/run/secrets/sn-password \
SN_CREDENTIAL_STORE=encrypted-file \
SN_STORE_FILE=/data/session.enc \
SN_STORE_KEY_FILE=/run/secrets/store.key \
mcp-standardnotes-login --non-interactive
```

- The password is read from `SN_PASSWORD_FILE` (one trailing newline is
  ignored). It stays in memory only for the root-key derivation and is never
  logged or stored. Only the derived server password is sent to Standard Notes.
- If the account has two-factor authentication, the code is read from
  `SN_MFA_CODE_FILE`, or otherwise from one line of stdin
  (`echo 123456 | mcp-standardnotes-login --non-interactive`). It is only read
  if the server asks for it.
- Missing `SN_EMAIL` / `SN_PASSWORD_FILE` or a misconfigured store fail before
  any request to Standard Notes, so they cannot use up rate-limited login
  attempts.
- The long-running server never reads `SN_PASSWORD_FILE` and never logs in by
  itself; it only resumes the stored session.

Recommended flows in Kubernetes (details in [kubernetes.md](./kubernetes.md#4-log-in)):

- **Interactive, works with 2FA:** `kubectl exec -it <pod> -- /nodejs/bin/node dist/cli/login.js`
  (the distroless image has no shell) with the store variables already set on
  the pod, then restart the Deployment.
- **One-shot Job:** the chart's optional `loginJob` runs `--non-interactive`
  with the password in a temporary Secret mounted as a file; delete the
  Secret afterwards. Codes from an authenticator app expire quickly, so prefer
  the interactive flow when 2FA is on.

`mcp-standardnotes-logout` deletes the session from the selected store.

## Session persistence and expiry

- Every token refresh and every sync-token update is written to the store
  (atomically for `encrypted-file`). A failed write is logged and the request
  still succeeds; the in-memory session stays valid and the next write retries.
- If Standard Notes rejects the **refresh** token (expired or revoked), the
  server logs one `re-login required` error, `/readyz` answers
  `503 {"status":"relogin_required"}`, and every vault call fails immediately.
  It does not retry: Standard Notes rate-limits authentication. Log in again
  and restart the server. `/healthz` stays `200`, because restarting cannot fix
  an expired session.
- The same applies at startup in HTTP mode: if there is no stored session yet,
  the stored session belongs to a different `SN_SERVER_URL`, or it can no
  longer be refreshed, the process stays up with `/healthz` `200` and `/readyz`
  `503 relogin_required` instead of exiting, so the orchestrator does not
  restart it and retry the login in a loop, and a fresh container can wait for
  `kubectl exec … login`. (stdio mode exits with the error.)
- Network errors, `429` and `5xx` during a refresh are treated as temporary:
  the call fails and the next request tries again.

## Concurrency and the one-replica constraint

All requests share one Standard Notes client. Inside it:

- An async mutex serialises every operation: full syncs, every write path and
  session persistence. Reads queue too, so a read sent after a write sees it.
  The mutex is re-entrant, so a write that forces a full sync inside the lock
  does not deadlock.
- Token refresh is single-flight: concurrent `401`s share one
  `/v1/sessions/refresh` call. Refresh tokens rotate, so a second refresh with
  the same token would fail and lose the session.

Serialisation is **in-process only**. Run exactly **one replica** per account
and session store. Two processes (two pods, or a pod plus a desktop instance
using the same encrypted file) would each rotate the refresh token, and one of
them would lose the session. In Kubernetes use `replicas: 1` with
`strategy: Recreate`, so an old and a new pod never run at the same time.
