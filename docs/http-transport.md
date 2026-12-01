# Streamable HTTP transport

By default `mcp-standardnotes` speaks MCP over **stdio** and opens no network
port. Set `MCP_TRANSPORT=http` to serve the same tools over the MCP
**Streamable HTTP** transport instead, so remote clients (Claude Code on
another machine, n8n, Hermes agents) can reach one shared server.

The rule for this mode:

> stdio is the default; HTTP is opt-in, requires bearer auth + tool-level
> authorisation, binds to loopback unless explicitly configured, and must sit
> behind TLS terminated upstream.

The process itself **does not speak TLS**. Put it behind an Ingress, service
mesh or reverse proxy that terminates TLS, or keep it on loopback.

> **Session storage.** HTTP mode resumes a stored Standard Notes session; it
> never logs in by itself. Log in first with `mcp-standardnotes-login` using the
> same store settings. On a headless host or in a container, use
> `SN_CREDENTIAL_STORE=encrypted-file` and `--non-interactive` login. See
> [credential-store.md](./credential-store.md).

## How it works

- `POST /mcp`: Streamable HTTP in **stateless** mode. Each request gets a fresh
  MCP server and transport (JSON responses, no SSE session). All requests share
  one Standard Notes client, so decrypted notes stay in this process's memory.
- `GET /mcp`, `DELETE /mcp`: `405` with `Allow: POST`. There are no sessions to
  stream from or end.
- `GET /healthz`: liveness. `200 {"status":"ok"}` once the process is up.
- `GET /readyz`: readiness. `200 {"status":"ready"}` once the initial sync has
  finished, `503 {"status":"starting"}` before that, and
  `503 {"status":"relogin_required"}` once Standard Notes has rejected the
  refresh token (log in again, then restart).
- Any other path: `404`.

Health endpoints need no token, return no vault data, and skip the Host check
(Kubernetes probes send the pod IP as `Host`).

## Set up

### 1. Mint one token per client

```bash
mcp-standardnotes-token --id claude-code --scopes notes:read,notes:write,tags:read,tags:write,sync
# from a clone:
npm run token -- --id n8n --scopes notes:read,tags:read
```

The command prints a 32-byte random token **once** and the JSON entry that
holds only its SHA-256. Store the token in the client's secret store. Put the
entries in a JSON array in the tokens file:

```json
[
  { "id": "claude-code", "sha256": "<64 hex>", "scopes": ["notes:read", "notes:write", "tags:read", "tags:write", "sync"] },
  { "id": "n8n", "sha256": "<64 hex>", "scopes": ["notes:read", "tags:read"] }
]
```

The server refuses to start if the file is missing, empty or invalid (unknown
scope, bad hash, duplicate id or hash, extra fields). To revoke a client, remove
its entry and restart. The file is read once at startup.

### 2. Start the server

```bash
MCP_TRANSPORT=http \
MCP_AUTH_TOKENS_FILE=/etc/mcp-standardnotes/tokens.json \
SN_EMAIL=you@example.com \
mcp-standardnotes
```

It listens on `127.0.0.1:8080` by default.

### Configuration

| Variable | Default | Description |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | `http` enables this mode. Anything other than `stdio`/`http` is a startup error. |
| `MCP_AUTH_TOKENS_FILE` | *required in http mode* | Path to the tokens file above. |
| `MCP_HTTP_HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` only behind a TLS-terminating proxy; a warning is logged when the address is not loopback. |
| `MCP_HTTP_PORT` | `8080` | Bind port (`0` = any free port). |
| `MCP_ALLOWED_HOSTS` | `localhost`, `127.0.0.1`, `[::1]` at the bound port | Comma-separated accepted `Host` headers (`host` or `host:port`; an entry without a port matches any port). Set it to the public hostname behind an Ingress, or the Service name in-cluster. Other hosts get `403`. |
| `MCP_ALLOWED_ORIGINS` | *none* | Comma-separated accepted `Origin` values (`https://host[:port]`). Requests without `Origin` (non-browser clients) are allowed; a request with any other `Origin` gets `403`. No CORS headers are ever sent. |
| `MCP_HTTP_MAX_BODY_BYTES` | `12582912` (12 MiB) | Request body cap, enforced while streaming. Enough for a 10 MB note in JSON. |
| `MCP_RATE_LIMIT_PER_MIN` | `120` | Requests per minute per token (token bucket). |
| `MCP_HTTP_MAX_CONCURRENT` | `4` | Maximum in-flight `/mcp` requests across all tokens; more get `503`. Standard Notes work is serialised inside the shared client whatever this is set to, so extra slots let requests queue instead of being refused. Each slot can buffer a full request body. |

The `SN_*` policy flags still apply and cap every token: `SN_READ_ONLY` removes
every write tool, `SN_ALLOW_PERMANENT_DELETE` is still needed for purges, and
`SN_ALLOW_TAG_DELETE=false` removes `tags_delete`.

## Scopes

| Scope | Tools |
|---|---|
| `notes:read` | `notes_list`, `notes_search`, `notes_get`, `notes_stats` |
| `notes:write` | `notes_create`, `notes_create_many`, `notes_update` |
| `notes:delete` | `notes_delete` (move to trash) |
| `notes:purge` | `notes_delete` with `permanent: true`; also requires `SN_ALLOW_PERMANENT_DELETE=true` |
| `tags:read` | `tags_list`, `tags_get` |
| `tags:write` | `tags_create`, `tags_update`, `tags_attach`, `tags_detach` |
| `tags:delete` | `tags_delete` |
| `sync` | `sync` |

Each request's MCP server registers **only** the tools the token's scopes allow
after the policy is applied, so other tools never appear in `tools/list` and
calling one fails as an unknown tool. Every handler checks the grant again
(defence in depth). A token whose scopes leave no usable tool under the current
policy gets `403`.

## Responses and limits

| Status | When |
|---|---|
| `400` | Malformed JSON (JSON-RPC `-32700`), or a JSON-RPC **batch** (array body, JSON-RPC `-32600`). Send one request per POST. |
| `401` + `WWW-Authenticate: Bearer` | Missing, malformed, too short (< 43 chars) or unknown bearer token. |
| `403` | `Host` or `Origin` not allowlisted, or the token has no usable tool. |
| `405` + `Allow: POST` | `GET`/`DELETE`/other methods on `/mcp`. |
| `413` | Body larger than `MCP_HTTP_MAX_BODY_BYTES` (the connection is closed). |
| `415` | `Content-Type` is not `application/json`. |
| `429` + `Retry-After` | Token over `MCP_RATE_LIMIT_PER_MIN`. |
| `503` + `Retry-After` | Initial sync still running, or `MCP_HTTP_MAX_CONCURRENT` reached. |

A request holds its `MCP_HTTP_MAX_CONCURRENT` slot until its tool call has
finished, even if the client disconnects first. Tool calls are not cancellable,
so freeing the slot early would let more work pile up than the cap allows.

Every response carries `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff`. Header, request and keep-alive timeouts are
set (15 s, 60 s, 5 s).

### Audit log

Each `/mcp` request writes one redacted line to stderr:

```
[info] mcp request {"tokenId":"n8n","method":"tools/call","tool":"notes_search","status":200,"outcome":"ok","latencyMs":42}
```

Tool arguments, results, note content and tokens are never logged.

## Behind an Ingress or Gateway

The server works behind any Ingress controller or Gateway API implementation. Nothing in it is tied to one
controller. Traefik is used as the example below, but the same points apply to
ingress-nginx, HAProxy and others.

- **TLS terminates at the Ingress.** Keep the Service `ClusterIP` and never
  expose the pod port directly.
- **`Host` header.** Add the Ingress hostname to `MCP_ALLOWED_HOSTS`, e.g.
  `MCP_ALLOWED_HOSTS=notes.internal.example`. Traefik forwards the original
  `Host` by default. If your controller rewrites it, list the rewritten value
  instead.
- **Body size.** Allow at least `MCP_HTTP_MAX_BODY_BYTES` (12 MiB by default).
  Traefik sets no request-body limit by default. ingress-nginx needs
  `nginx.ingress.kubernetes.io/proxy-body-size: "12m"`.
- **Responses are plain JSON**, not SSE streams, so proxy buffering needs no
  special settings.
- **Client IPs are not trusted.** Rate limits are per token, so
  `X-Forwarded-For` is never read and no trusted-proxy setting is needed.
- **Exposure is your choice.** For a private Ingress, use an internal ingress
  class or entrypoint, or a LAN/VPN-only load balancer. Bearer tokens are still
  required either way.

A minimal Traefik example (standard `networking.k8s.io/v1` Ingress):

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: mcp-standardnotes
  annotations:
    traefik.ingress.kubernetes.io/router.entrypoints: websecure
    traefik.ingress.kubernetes.io/router.tls: "true"
spec:
  ingressClassName: traefik   # or your own, e.g. a private/internal class
  tls:
    - hosts: [notes.internal.example]
      secretName: mcp-standardnotes-tls
  rules:
    - host: notes.internal.example
      http:
        paths:
          - path: /mcp
            pathType: Exact
            backend:
              service:
                name: mcp-standardnotes
                port:
                  number: 8080
```

### Gateway API (`HTTPRoute`)

With the Gateway API, TLS is configured on the Gateway's `HTTPS` listener, and
the route only attaches to it. Use a listener that terminates TLS, and add the
route's hostname to `MCP_ALLOWED_HOSTS`. Request-body limits are not part of
the Gateway API spec, so check your implementation's default against 12 MiB.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: mcp-standardnotes
spec:
  parentRefs:
    - name: internal-gateway      # your Gateway
      namespace: gateway-system
      sectionName: https          # an HTTPS listener
  hostnames: [notes.internal.example]
  rules:
    - matches:
        - path:
            type: Exact
            value: /mcp
      backendRefs:
        - name: mcp-standardnotes
          port: 8080
```

This uses only core `HTTPRoute` fields, so it works with Traefik's Gateway
provider, Cilium, Envoy Gateway, Istio and other conformant implementations.

In both cases only `/mcp` is routed. `/healthz` and `/readyz` are for kubelet
probes and stay inside the cluster. The Helm chart generates either the
Ingress or the HTTPRoute from values: see [kubernetes.md](./kubernetes.md).

## Client setup

Replace `https://notes.example.com/mcp` with your endpoint and `<token>` with
the client's token.

### Claude Code

```bash
claude mcp add --transport http standardnotes https://notes.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

### n8n

1. Add an **MCP Client Tool** node to your AI Agent.
2. **Endpoint**: `https://notes.example.com/mcp`.
3. **Server Transport**: **HTTP Streamable**.
4. **Authentication**: **Header Auth**, with a credential whose name is
   `Authorization` and whose value is `Bearer <token>` (or **Bearer Auth** with
   the token, where your n8n version offers it).
5. Optionally restrict **Tools to Include** further. The token's scopes are the
   real limit.

If n8n runs in a browser-facing setup that sends an `Origin` header, add that
origin to `MCP_ALLOWED_ORIGINS`.

### Hermes (or any Streamable HTTP client)

Configure a remote MCP server with transport **Streamable HTTP** (sometimes
called "HTTP" or "streamable-http"), the URL above, and a static header
`Authorization: Bearer <token>`. For example, in a YAML-style agent config:

```yaml
mcp_servers:
  standardnotes:
    url: https://notes.example.com/mcp
    headers:
      Authorization: "Bearer ${STANDARDNOTES_MCP_TOKEN}"
```

Adapt the keys to your Hermes version. The client must send
`Accept: application/json, text/event-stream`, as the Streamable HTTP spec
requires.

## Threat model summary

**What this mode adds:** a network endpoint that can read, and depending on
scopes change, a decrypted vault. Decrypted note content crosses the network
in tool responses.

- **Stolen token = that client's scopes on your vault.** Give each client its
  own token with the narrowest scopes. Revoke by deleting its entry and
  restarting. Tokens are 256-bit random values; only SHA-256 hashes are stored,
  and they are compared in constant time.
- **No TLS in process.** Anyone on the path between proxy and process can read
  traffic. Keep that hop local (loopback, same pod, or a mesh with mTLS).
- **DNS rebinding / browsers.** Host and Origin allowlists reject requests that
  a malicious web page could make to a local server. No CORS headers are sent.
- **Abuse.** Body size, per-token rate, concurrency and timeouts limit
  resource use. Destructive tools need their own scopes, and purges also need
  the operator flag.
- **Logs.** The audit log records who called which tool and how it ended,
  never arguments or results.
- **Session at rest:** the master key and the session stay in the server
  process and the selected credential store (OS keychain, or an
  XChaCha20-Poly1305 encrypted `0600` file). See
  [credential-store.md](./credential-store.md).

**Hard constraint: one replica.** Sync, writes and token refresh are
serialised inside the process (async mutex, single-flight refresh), not across
processes. Run exactly one instance per account and session store; a second
one would rotate the refresh token underneath the first and lose the session.
See [credential-store.md](./credential-store.md#concurrency-and-the-one-replica-constraint).
