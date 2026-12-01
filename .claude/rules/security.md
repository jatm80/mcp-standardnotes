# Security rules

<important if="any change touching auth, crypto, logging, storage, or network">
- Never `console.log` to stdout (breaks MCP stdio; stays unused in HTTP mode). Use stderr.
- Never log or persist: password, rootKey, masterKey, serverPassword, itemsKey, JWT, session token, HTTP bearer tokens (only their SHA-256 is stored), tool arguments or results.
- Always route through `security/redact.ts` before any log.
- Never write a secret to `.env` — persist sessions only through the selected `CredentialStore` (OS keychain via `keytar`, or the encrypted-file store). No plaintext session file.
- Transport: stdio is the default; HTTP is opt-in, requires bearer auth + tool-level authorisation, binds to loopback unless explicitly configured, and must sit behind TLS terminated upstream. No other network transport, no unauthenticated endpoint that returns vault data, and every HTTP-exposed tool must be gated by a token scope.
- Never disable TLS verification (`rejectUnauthorized: false` is forbidden).
- Every MCP tool input is validated by zod before use.
- `npm audit` HIGH/CRITICAL = blocker.
</important>
