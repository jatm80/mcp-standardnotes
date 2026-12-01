# Plan — Kubernetes-native Standard Notes MCP

> **Status: DRAFT — awaiting review and approval.** No roadmap work starts until this plan is approved.
> Baseline reviewed: `main` @ `749d466` (v0.6.0), fork of `lozit/mcp-standardnotes`.

## 1. Objective

Extend `mcp-standardnotes` so it can run headless in Kubernetes and be reached remotely by Hermes agents, Claude Code and n8n, while:

- keeping the existing protocol-004 E2EE implementation unchanged (crypto primitives stay in `libsodium-wrappers-sumo`);
- keeping stdio (local) mode the default and fully backwards compatible;
- never logging or persisting passwords, keys, tokens or decrypted note content in clear text.

## 2. How the review was done

- Read every module under `src/`, the CI/publish workflows, `package.json`, `server.json`, `.claude/` rules and the docs.
- Ran the existing suite (111 tests, all passing) and `npm audit`.
- Wrote throwaway probes (not committed) to check two findings at runtime:
  - **Redaction probe**: passed typical secret-bearing objects through `redact()` / `redactString()`.
  - **Redirect probe**: pointed `http.login()` / `http.sync()` at a local server that answers `307` to a second origin, and recorded what the second origin received.
- No real Standard Notes credentials or network calls to Standard Notes were used.

## 3. Validation of the preliminary security findings

Verdicts: **Confirmed** = reproduced or unambiguous in code; **Partial** = real but narrower than stated.

| # | Finding | Verdict | Evidence | Severity | Fixed in |
|---|---------|---------|----------|----------|----------|
| F1 | Server URL not validated; HTTPS not required | **Confirmed** | `src/server.ts:37`, `src/cli/login.ts:74` read `SN_SERVER_URL` without validation. The redirect probe logged in over plain `http://` without complaint. In addition, `src/sn/client.ts:238` ignores `SN_SERVER_URL` on resume and trusts the `serverUrl` stored in the session blob. | High | PR 0 |
| F2 | HTTP redirects followed | **Confirmed** | `src/sn/http.ts:194` calls undici `fetch` with the default `redirect: "follow"`. In the probe, a cross-origin `307` re-sent the **`/v2/login` body, including the derived `serverPassword`**, to the second origin. undici did remove `Authorization` on the cross-origin hop, but it keeps the header on same-origin redirects. | High | PR 0 |
| F3 | Credential/log redaction incomplete | **Confirmed** | `src/security/redact.ts:1-4`. The key regex uses `\b…\b` on camelCase names, so `access_token`, `refresh_token`, `masterKeyHex`, `sessionPayload`, `pw_nonce`, `code_verifier`, `enc_item_key`, `mfa_*`, `secret`, `cookie`, `apiKey` and short `Bearer x.y.z` JWTs all passed through **unredacted**. It also over-redacts: every UUID (36 chars) is masked, which makes logs harder to diagnose. Note `text`/`title` values are never masked. `src/cli/login.ts:89` logs the account email. | Medium | PR 0 |
| F4 | Protected-note information leaks | **Confirmed** | `maskProtected` (`src/tools/notes.ts:86`) only masks list/search output. (a) `notes_stats` returns **cleartext titles** of protected notes in `largest`/`oldest`/`newest` (`src/sn/client.ts:728-736`). (b) `notes_search` matches on the **body of protected notes** (`client.ts:768`), so whether a masked hit appears acts as a content oracle that can be queried repeatedly. (c) Protected notes are counted in `totalTextBytes`/`byNoteType` (low). (d) `tags_attach`/`tags_detach` do not check the protected/locked flags (low, because they modify the tag, not the note). | Medium | PR 0 |
| F5 | No read-only mode; permanent delete enabled by default | **Partial** | No read-only mode exists: all 16 tools are always registered (`src/server.ts:58-148`). `notes_delete` requires an explicit `permanent: true` argument (`src/tools/notes.ts:77`), which satisfies the CLAUDE.md rule, but an operator cannot disable purging. `tags_delete` is always permanent. | Medium | PR 0 |
| F6 | Unnecessary upstream publishing workflow | **Confirmed** | `.github/workflows/publish-mcp.yml` publishes to npm and to the MCP Registry under upstream's identity (`io.github.lozit/...`). It downloads `mcp-publisher` from `releases/latest` with `curl \| tar`, with no version pin and no checksum (supply-chain risk). It is not needed in this fork. | Medium | PR 0 |
| F7 | Actions not pinned to SHAs; no security scanning | **Confirmed** | `ci.yml:15-29`, `publish-mcp.yml:15-17` use mutable tags (`@v7`). `ci.yml` has no `permissions:` block, so it inherits the repository's default token permissions. There is no CodeQL, dependency review, secret scanning or workflow linting. | Medium | PR 0 |

### Additional findings from this review

| # | Finding | Evidence | Severity | Fixed in |
|---|---------|----------|----------|----------|
| A1 | **`npm audit` fails today**: 1 critical (`proxy-addr`), high in direct deps `@modelcontextprotocol/sdk` 1.30.0, `undici` 7.29.0 and `zod`, plus transitive `body-parser`, `fast-uri`, `vite`, `source-map-js`. This breaks CLAUDE.md non-negotiable #9, and the CI `audit` job should already be failing. | `npm audit` | High | PR 0 (merge blocker) |
| A2 | No concurrency control. The MCP SDK handles requests concurrently, but `fullSync`, the write paths and token refresh share mutable `ClientState` with no lock. Two concurrent 401s each call `/v1/sessions/refresh` with the same rotating refresh token: the second refresh fails and the session can be lost. Becomes likely under HTTP with several agents. | `src/sn/client.ts:277-318` | High (for HTTP) | PR 2 |
| A3 | With `SN_CERT_FINGERPRINT` set, the custom `checkServerIdentity` **replaces** Node's hostname verification. The leaf-certificate pin is still strong, but hostname checking is lost and the pin cannot rotate (only one fingerprint accepted). | `src/sn/http.ts:68` | Low | PR 0 |
| A4 | `notes_update.text` only limits characters, not UTF-8 bytes (up to about 40 MB). `notes_create` checks bytes correctly. | `src/tools/notes.ts:60` | Low | PR 0 |
| A5 | Conflict errors embed `JSON.stringify(conflict)`, which includes the server item's encrypted content and metadata, in messages returned to the LLM and to logs. | `src/sn/client.ts:610, 822` | Low | PR 0 |
| A6 | `keytar` is a hard native dependency. It needs libsecret/D-Bus, which is unavailable in a minimal container, so headless use is impossible today. | `src/sn/session.ts:1` | Blocker for K8s | PR 2 |
| A7 | `dump-note` prints decrypted note JSON to stdout. This is a deliberate debugging CLI, not reachable via MCP, but it must never ship in the container entrypoint. | `src/cli/dump-note.ts:100` | Info | PR 3 (exclude) |
| A8 | `docs/remote-agent-bridge.md` documents the current workaround for remote use: stdio bridged to HTTP via Cloudflare tunnel. PR 1 supersedes it, and the doc should point to the native transport. | docs | Info | PR 1 |

**Not found:** no malicious code, no telemetry, no outbound calls other than the configured SN endpoint, no hand-rolled cryptographic primitives. All crypto goes through `src/sn/crypto.ts` → libsodium. This matches the preliminary assessment.

## 4. Policy conflict that needs an explicit decision

`CLAUDE.md` (Security requirement #3), `.claude/rules/security.md` and `ROADMAP.md` ("Explicitly out of scope") all state **stdio only: refuse network transports**. PR 1 deliberately reverses this. The plan treats that as a governance change, not a silent one:

- PR 1 updates `CLAUDE.md`, `.claude/rules/security.md`, `SECURITY.md` and `ROADMAP.md`. The new rule: *stdio is the default; HTTP is opt-in, requires bearer auth plus tool-level authorisation, is never exposed without TLS at the edge, and binds to loopback unless explicitly configured.*
- The risks this introduces (remote attack surface, token theft = vault access, decrypted content crossing the network) and their mitigations are listed in §6.

**Approving this plan approves that policy change.**

## 5. Target architecture

```
 Hermes / Claude Code / n8n
        │  HTTPS + Authorization: Bearer <per-client token>
        ▼
 [Ingress (TLS) or in-cluster Service]   ← NetworkPolicy: only allowed namespaces
        ▼
 mcp-standardnotes Pod (non-root, RO rootfs, 1 replica)
   ├─ HTTP: POST /mcp (Streamable HTTP, stateless), /healthz, /readyz
   ├─ AuthN: bearer → token id + scopes   AuthZ: scope → allowed tools
   ├─ SnClient (unchanged protocol-004 code) + async mutex
   └─ CredentialStore: encrypted file on PVC (key from K8s Secret)
        │  HTTPS only, no redirects, optional cert pin
        ▼
 Standard Notes API (only permitted egress, plus DNS)
```

## 6. Pull request roadmap

Each PR has its own branch from up-to-date `main`, its own PR, CI green including `npm audit`, and is **never auto-merged**. PRs are stacked in order (0 → 1 → 2 → 3); a later PR is rebased once the earlier one merges.

### PR 0 — Security hardening (`sec/pr0-hardening`)

**Changes**
1. **Server URL validation** (new `src/sn/serverUrl.ts`, used by `server.ts`, `cli/login.ts`, `client.ts`):
   - parse with `URL`; require `https:`; reject userinfo, query and fragment; normalise the trailing slash;
   - allowlist `SN_ALLOWED_HOSTS` (default `api.standardnotes.com`); self-hosted users add their host;
   - `http:` only for loopback hosts when `SN_ALLOW_INSECURE_LOCALHOST=true` (for local self-hosted tests);
   - on resume, the stored `serverUrl` must equal the configured one, otherwise refuse with a "re-login" error (fixes F1 resume bypass).
2. **No redirects**: `redirect: "error"` in `snFetch`; a 3xx becomes a clear `SnApiError("unexpected redirect")`.
3. **Cert pinning fix (A3)**: run `tls.checkServerIdentity` first, then the fingerprint check; accept a comma-separated list of pins so a rotation can overlap.
4. **Redaction rewrite** (`security/redact.ts`):
   - normalise keys (lowercase, strip `_`/`-`) and match against a denylist: `password`, `pw`, `pwnonce`, `mk`, `ak`, `masterkey*`, `rootkey`, `itemskey`, `encitemkey`, `serverpassword`, `session*`, `*token`, `codeverifier`, `codechallenge`, `mfa*`, `secret`, `apikey`, `authorization`, `cookie`, `jwt`, `content`, `text`;
   - value patterns for JWTs (`xxx.yyy.zzz`), `Bearer …`, protocol strings `004:…` and long base64/hex, while leaving UUIDs intact;
   - mask emails in logs (`a***@example.com`); table-driven tests that include all F3 probe cases.
5. **Protected notes (F4)**:
   - `searchNotes` skips protected notes entirely;
   - `stats` excludes protected notes from `largest`/`oldest`/`newest` and from byte totals, and reports `protected: <count>` only;
   - `tags_attach`/`tags_detach` refuse protected or locked notes;
   - optional `SN_HIDE_PROTECTED=true` drops them from listings altogether (default stays "masked" for compatibility).
6. **Read-only mode and delete policy (F5)**:
   - `SN_READ_ONLY=true` registers only read tools and also guards at handler level (defence in depth);
   - `SN_ALLOW_PERMANENT_DELETE` defaults to **false**: `notes_delete permanent:true` is rejected with an explanatory error. The explicit-argument requirement is kept;
   - `tags_delete` is gated by `SN_ALLOW_TAG_DELETE` (default `true` locally; see open question Q3).
   - ⚠ Behaviour change: permanent purge becomes opt-in. Documented in CHANGELOG under "Security".
7. **Small fixes**: byte-length refine on `notes_update.text` (A4); conflict errors report only `type` and `uuid` (A5); server version read from `package.json`.
8. **Supply chain (F6, F7, A1)**:
   - delete `publish-mcp.yml`; repoint `package.json`/`SECURITY.md` URLs to the fork; keep `server.json` only if Q5 says so;
   - pin every action to a full commit SHA (with a `# vX.Y.Z` comment, kept current by Dependabot); add top-level `permissions: contents: read`;
   - add `codeql.yml` (JS/TS, `security-extended`), `dependency-review.yml` on PRs (fail on high), `zizmor` workflow lint, and gitleaks secret scan;
   - upgrade `@modelcontextprotocol/sdk`, `undici` (stay on 7.x for Node 20), `zod` (migrated to 4.x after review: the zod 3 advisory GHSA-mrhx-c7xc-m3w5 has no 3.x fix), and refresh overrides/dev deps until `npm audit --audit-level=high` is clean.

**Tests**: URL validator matrix; redirect is rejected (local 307 server, same as the probe); redaction table; protected-note handling for search/stats/tags; read-only tool registration; permanent-delete gate; the existing 111 tests stay green.

### PR 1 — Native Streamable HTTP transport (`feat/pr1-http-transport`)

**Design**
- `MCP_TRANSPORT=stdio|http` (default **stdio**, so existing users see no change).
- `StreamableHTTPServerTransport` from the official SDK in **stateless mode**: one `McpServer` plus transport per request, sharing one `SnClient` (the decrypted cache stays in process memory only). Served by `node:http` directly, with no Express, to keep the attack surface small.
- Endpoints: `POST /mcp` (authenticated); `GET`/`DELETE /mcp` → 405 (no SSE sessions in stateless mode); `GET /healthz` (liveness) and `GET /readyz` (ready once the first sync succeeds). Health endpoints are unauthenticated and return no vault data.

**Authentication**
- `MCP_AUTH_TOKENS_FILE` points to a JSON/YAML file mounted from a K8s Secret: `[{ id, sha256, scopes }]`. Only **SHA-256 hashes** of tokens are stored.
- Comparison uses constant-time `timingSafeEqual` on the hashes. Tokens must be ≥ 32 random bytes, generated by a `mcp-standardnotes-token` helper CLI that prints the token once together with its hash.
- One token per client (`hermes`, `claude-code`, `n8n`), each revocable independently. No token, a malformed header or an unknown token → `401` with `WWW-Authenticate: Bearer`.
- The server refuses to start in HTTP mode without at least one token.

**Server-side tool authorisation**
- Scopes: `notes:read`, `notes:write`, `notes:delete`, `tags:read`, `tags:write`, `tags:delete`, `sync`, and `notes:purge` (also requires `SN_ALLOW_PERMANENT_DELETE`).
- The per-request `McpServer` only **registers the tools the token's scopes allow**, so forbidden tools never appear in `tools/list` and `tools/call` returns "unknown tool". A second check inside each handler wrapper adds defence in depth. `SN_READ_ONLY` caps every token.

**HTTP security controls**
- Bind `127.0.0.1` by default; `MCP_HTTP_HOST=0.0.0.0` is required explicitly in-cluster.
- Body limit 12 MB (enough for a 10 MB note in JSON); `Content-Type: application/json` required; `headersTimeout`/`requestTimeout`; max concurrent requests.
- Per-token token-bucket rate limit → `429`.
- Host/Origin validation (DNS-rebinding protection via the SDK's `allowedHosts`/`allowedOrigins`); no CORS by default.
- Security headers (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, …).
- No TLS inside the process: TLS terminates at the Ingress or mesh. This is documented, and a startup warning is logged when bound to a non-loopback address.
- **Audit log** (stderr, redacted): token id, JSON-RPC method, tool name, outcome, latency. **Never** arguments or results.

**Documentation**
- Client setup for Claude Code (`claude mcp add --transport http … --header "Authorization: Bearer …"`), n8n (MCP Client Tool node, Streamable HTTP, header auth) and Hermes.
- Rewrite `docs/remote-agent-bridge.md`; update CLAUDE.md and the security rules (§4).

**Tests**: SDK `Client` + `StreamableHTTPClientTransport` against an in-process server with a mocked `SnClient`; full auth matrix (missing, bad, revoked and valid tokens; per-scope `tools/list` and `tools/call`); oversized body → 413; rate limit → 429; bad Host/Origin → 403; stdio regression test.

### PR 2 — Credential storage and sync serialisation (`feat/pr2-credentials-sync`)

**Pluggable `CredentialStore`** (`src/sn/store/`): `load / save / delete` interface; chosen with `SN_CREDENTIAL_STORE=keychain|encrypted-file` (default `keychain` = today's behaviour).
- `keychain`: current keytar code, loaded through dynamic `import()`. `keytar` moves to `optionalDependencies`, with a clear error if it is selected but missing.
- `encrypted-file`: the `StoredSession` JSON encrypted with **libsodium `crypto_aead_xchacha20poly1305_ietf`**. No new primitives.
  - Key: 32 random bytes from `SN_STORE_KEY_FILE` (K8s Secret).
  - AAD binds a format version, the email and the server URL.
  - Versioned envelope `{ v, nonce, ct }`; atomic write (temp file → `fsync` → `rename`); mode `0600`; refuses to load a file with wider permissions or a wrong AAD.
  - Key rotation: accept an old key for decryption and re-encrypt with the new one.
- The plaintext `SN_SESSION_FILE` idea from ROADMAP is **not** implemented.

**Headless authentication**
- `mcp-standardnotes-login` gains `--non-interactive`. It reads the password from `SN_PASSWORD_FILE` and an optional MFA code from `SN_MFA_CODE_FILE` or stdin, and writes the session to the selected store.
- The password stays only in memory and is zeroed or dropped after deriving the root key, as today.
- Recommended flow: a one-shot `kubectl exec -it … login` (interactive, so MFA works) or a K8s Job using a temporary Secret that is deleted afterwards (see Q2).
- The long-running server **never** receives the password.

**Session persistence**: every token refresh and sync-token update persists atomically to the store. Refresh-token expiry surfaces `/readyz` = not ready plus a clear "re-login required" log; no retry loop (Standard Notes rate-limits auth).

**Serialisation (A2)**
- A small in-house async mutex (no new dependency) serialises `fullSync`, every write path and the persist operation.
- **Single-flight refresh**: concurrent 401s share one refresh promise.
- Deployment is pinned to **one replica** (rotating refresh tokens and a single file store); documented as a hard constraint.

**Tests**: store round-trip, tamper/AAD/permission rejection, key rotation; concurrent-401 test proving one refresh call; concurrent read/write ordering; keytar-absent fallback; non-interactive login with mocked HTTP.

### PR 3 — Secure Kubernetes deployment (`feat/pr3-k8s`)

**Image**
- Multi-stage `Dockerfile`: `node:22-bookworm-slim` build → `gcr.io/distroless/nodejs22-debian13:nonroot` runtime, both **pinned by digest**. (Changed from `debian12` during review: its latest `libssl3` still failed the Trivy HIGH/CRITICAL gate.)
- `npm ci --omit=dev --omit=optional` (so no keytar or native build); only `dist/` and production `node_modules`; `dump-note` excluded.
- UID 65532, no shell, `.dockerignore`; entrypoint `node dist/index.js` with `MCP_TRANSPORT=http`.

**CI (GHCR)**: `container.yml` with SHA-pinned actions and least-privilege `permissions` (`packages: write` and `id-token: write` only on the publish job).
- Builds on PRs without pushing; on `main`/tags it pushes `ghcr.io/jatm80/mcp-standardnotes`.
- Generates an **SBOM** (Syft, SPDX + CycloneDX) attached as an attestation, plus build provenance.
- **Trivy/Grype scan fails the build on HIGH/CRITICAL**.
- **cosign** keyless signing.

**Helm chart** (`deploy/helm/mcp-standardnotes`)
- `Deployment`: `replicas: 1`, `strategy: Recreate`, `automountServiceAccountToken: false`.
- Pod/container `securityContext`: non-root, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`, drop `ALL` capabilities, `seccompProfile: RuntimeDefault`.
- `/tmp` as an `emptyDir` with a size limit; resource requests and limits; liveness/readiness probes.
- `PVC` for the encrypted session (`storageClassName` value; document using an encrypted-at-rest class).
- Secrets via `existingSecret` (auth-token hashes, store key); compatible with External Secrets / Sealed Secrets. The chart never renders secret values from `values.yaml` by default.
- `Service` ClusterIP.
- Optional `Ingress` (`networking.k8s.io/v1`), controller-agnostic:
  - `ingress.enabled` (default `false`), `ingress.className` (free-form, e.g. `traefik` or a private/internal class), `ingress.annotations` passed through verbatim, `ingress.hosts`, `ingress.tls`;
  - only `/mcp` is routed (health endpoints stay in-cluster);
  - TLS is required: the template fails if `ingress.enabled` and `ingress.tls` is empty;
  - `MCP_ALLOWED_HOSTS` is derived from `ingress.hosts` automatically;
  - a documented Traefik example (`router.entrypoints`, `router.tls` annotations). No controller-specific CRDs (e.g. Traefik `IngressRoute`/`Middleware`) are required; examples only.
- Optional Gateway API **`HTTPRoute`** (`gateway.networking.k8s.io/v1`), as an alternative to the Ingress:
  - `httpRoute.enabled` (default `false`), `httpRoute.parentRefs` (Gateway `name`/`namespace`/`sectionName`, free-form so any implementation works: Traefik, Cilium, Envoy Gateway, Istio, …), `httpRoute.hostnames`, `httpRoute.annotations`/`labels`;
  - one rule: an `Exact` path match on `/mcp` → the ClusterIP Service;
  - TLS is configured on the Gateway listener, not the route. The template fails if `parentRefs` is empty, and the docs require the referenced listener to be `HTTPS`;
  - `MCP_ALLOWED_HOSTS` is derived from `httpRoute.hostnames`;
  - enabling both `ingress` and `httpRoute` fails the render, to avoid accidental double exposure;
  - only the core, GA `HTTPRoute` fields are used, with no implementation-specific filters or policies;
  - the NetworkPolicy ingress rule takes a configurable selector for the Gateway's data-plane pods (by default the same selector used for the Ingress controller).
- **NetworkPolicies**:
  - default-deny ingress and egress;
  - ingress only from configured namespace/pod selectors (Hermes, n8n, ingress controller);
  - egress only to kube-dns (53/UDP+TCP) and TCP 443 to the SN endpoint.
  - Standard NetworkPolicy cannot match FQDNs, and `api.standardnotes.com` is behind Cloudflare with changing IPs. ~~The chart therefore ships an optional **`CiliumNetworkPolicy` with `toFQDNs`** (or an egress-proxy mode) plus an `ipBlock` fallback for self-hosted servers (see Q4).~~
  - **Decided (Q4): the cluster CNI is Calico, so no `CiliumNetworkPolicy` ships.** Only standard `networking.k8s.io/v1` NetworkPolicy is used (Calico OSS has no FQDN rules): egress to configurable `ipBlock` CIDRs on TCP 443 plus verbatim extra rules (in-cluster self-hosted SN, a transparent egress gateway). No public CIDR is baked in; the render fails until SN egress is configured. The server does not honour `HTTPS_PROXY`, so a forward egress proxy is not an option (documented in `docs/kubernetes.md`).
- **Headless login (Q2, decided):** `kubectl exec -it <pod> -- /nodejs/bin/node dist/cli/login.js` is the primary path; the chart also has an optional login `Job` (`loginJob.enabled: false` by default) running `login --non-interactive` from a temporary user-supplied Secret, `backoffLimit: 0`, `ttlSecondsAfterFinished`, co-scheduled with the server pod for the `ReadWriteOnce` volume. HTTP mode now stays up as `relogin_required` when no session exists yet, so a fresh pod waits for the login instead of crash-looping.
- Validated statically with `helm lint`, helm-unittest and `kubeconform` (including the `HTTPRoute` schema). ~~chart-testing in `kind`~~ (dropped, see below).

> **Scope change (maintainer decision):** runtime / end-to-end validation is **out of scope** for PR 3: no `kind` cluster, no chart-testing install, no self-hosted Standard Notes in CI, no manual capture against the SN cloud and no `docs/k8s-validation.md`. The section below is kept for reference only.

**Runtime network validation** *(dropped from scope)*
- **Automated (CI)**: `kind` cluster plus a **self-hosted Standard Notes server** (docker-compose / standalone image) and a throwaway account created by the test itself. End-to-end: login Job → server → MCP client over HTTP → CRUD. Then assert that egress outside the SN Service is blocked (an in-pod connect attempt to a non-allowed host must fail).
- **Manual (once, documented)**: a **disposable account on the official SN cloud**, created by the maintainer. Its credentials are typed into `kubectl exec` and never committed or put in CI. Traffic is captured (Hubble flow logs or `tcpdump` in the pod's netns) to confirm that only DNS and the SN endpoint are contacted. Results are recorded in `docs/k8s-validation.md`. The account is deleted afterwards.

## 7. Cross-cutting

**Backwards compatibility**

| Scenario | After all PRs |
|---|---|
| Existing stdio + keychain user, no new env vars | Unchanged, except `permanent:true` purges now need `SN_ALLOW_PERMANENT_DELETE=true`, and `http://` or non-allowlisted server URLs are refused (self-hosted users add `SN_ALLOWED_HOSTS`). Both are called out in the CHANGELOG. |
| Existing keychain session | Still loads; `serverUrl` must match config. |
| Protocol-004 crypto/framing | Untouched; existing protocol tests stay as the regression guard. |

**Testing principles**: vitest unit tests for every new module; integration tests use only mocks or a self-hosted SN instance; never production SN in CI; no fixtures with real encrypted data or keys (test keys are generated at runtime).

**Logging**: everything goes through `security/redact.ts`; stdout is reserved for the MCP protocol in stdio mode. In HTTP mode stdout stays unused as well, for consistency.

**Process**: one branch and one PR per roadmap item; PR descriptions include a security-impact section; no auto-merge; `npm audit` high/critical is a hard gate.

## 8. Open questions for the reviewer

1. **Policy change (§4)**: approve lifting the "stdio only" rule as described?
2. ~~**Headless login flow**: interactive `kubectl exec` (works with MFA, recommended) or a Job with a temporary password Secret? Does the account use MFA?~~
   **Decided:** interactive `kubectl exec` (`/nodejs/bin/node dist/cli/login.js`; the distroless image has no shell) is the primary, documented path. The chart also ships an optional login `Job`, disabled by default, that runs `login --non-interactive` with `SN_PASSWORD_FILE` (and optional `SN_MFA_CODE_FILE`) from a temporary user-supplied Secret, with no retries; the Secret is deleted and the Deployment restarted afterwards.
3. **`tags_delete`** has no trash state. Should it require an opt-in flag like permanent note deletion (default off in HTTP mode)?
4. ~~**Cluster CNI**: is Cilium (FQDN egress policies) available, or should the chart rely on an egress proxy or `ipBlock`?~~
   **Decided:** the CNI is **Calico**. The chart uses standard `networking.k8s.io/v1` NetworkPolicy only (default deny, ingress from configurable selectors, egress to kube-dns and `ipBlock` CIDRs on 443, plus extra rules). No `CiliumNetworkPolicy`.
5. **`server.json` / npm metadata**: remove entirely (fork is not published to npm or the MCP Registry), or keep for upstream-merge friendliness?
6. ~~**Ingress**: will remote clients (e.g. Claude Code on a laptop) reach the server through a public Ingress, or only in-cluster or over a VPN/mesh?~~
   **Decided:** remote clients connect through a Kubernetes Ingress. The chart stays **controller-agnostic** because the repository is public: users set their own `ingressClassName` and annotations. It must work out of the box with **Traefik**, and must also support the Gateway API (`HTTPRoute`) as an alternative to `Ingress`. The maintainer's own deployment uses a private Ingress, but no private or environment-specific values are committed.
7. **Protected notes**: keep "masked in listings" as the default, or hide them completely (`SN_HIDE_PROTECTED=true`) by default in HTTP mode?
8. ~~**Upstream**: should any PR 0 fixes (F2, F3, F4, A3) also be proposed upstream to `lozit/mcp-standardnotes`?~~
   **Decided:** all work stays on the fork (`jatm80/mcp-standardnotes`) for now. Upstream PRs will be considered only after the changes have been tested in the homelab. Each one needs a separate, explicit go-ahead from the maintainer.
