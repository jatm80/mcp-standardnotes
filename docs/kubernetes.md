# Kubernetes deployment

This guide runs `mcp-standardnotes` in Kubernetes in **Streamable HTTP** mode,
with the session kept in the **encrypted-file** store on a persistent volume.
It uses the container image built by `.github/workflows/container.yml` and the
Helm chart in [`deploy/helm/mcp-standardnotes`](../deploy/helm/mcp-standardnotes).

Read [http-transport.md](./http-transport.md) (tokens, scopes, limits, threat
model) and [credential-store.md](./credential-store.md) (session file, key,
headless login) first. This page only covers what is specific to Kubernetes.

What the chart sets up:

- one server pod (`replicas: 1`, `strategy: Recreate`), non-root UID 65532,
  read-only root filesystem, no privilege escalation, all capabilities dropped,
  `RuntimeDefault` seccomp, no service account token, a size-limited `/tmp`;
- a `ClusterIP` Service, and optionally an `Ingress` or a Gateway API
  `HTTPRoute` that publishes `/mcp` only;
- a PVC for the encrypted session file (`/data/session.enc`);
- secrets only from a Secret you create (`existingSecret`); the chart never
  renders secret values;
- default-deny `NetworkPolicy` objects: ingress only from the peers you list,
  egress only to cluster DNS and the Standard Notes API;
- an optional one-shot login `Job`, off by default.

## Hard constraints

- **Exactly one replica.** Sync, writes and token refresh are serialised
  inside the process, and Standard Notes rotates the refresh token. Two pods
  sharing an account would each refresh it and one of them would lose the
  session. The chart refuses `replicaCount` above 1 and uses the `Recreate`
  strategy, so an old and a new pod never run side by side. Do not add a
  HorizontalPodAutoscaler, and do not run a desktop instance against the same
  session file.
- **TLS terminates upstream.** The process does not speak TLS. Expose it only
  through an Ingress or a Gateway listener that terminates TLS, or keep it
  in-cluster.
- **The server never logs in by itself.** It resumes the stored session. Until
  one exists (first install, expired refresh token, changed `SN_SERVER_URL`),
  the pod stays up with `/healthz` `200` and `/readyz`
  `503 {"status":"relogin_required"}`, so it gets no traffic and is not
  restarted in a loop. Log in, then restart the Deployment.

## 1. Image

Images are published to `ghcr.io/jatm80/mcp-standardnotes` from `main`
(tag `main`), from release tags (`X.Y.Z`, `X.Y`) and as `sha-<commit>`, for
`linux/amd64` and `linux/arm64`. Pull by digest in production.

The image is distroless (`gcr.io/distroless/nodejs22-debian12:nonroot`): no
shell and no package manager. It contains `dist/` (without the `dump-note`
debugging CLI), production `node_modules` (without the optional `keytar`) and
`package.json`. Defaults: `MCP_TRANSPORT=http`, `MCP_HTTP_HOST=0.0.0.0`,
`MCP_HTTP_PORT=8080`, `SN_CREDENTIAL_STORE=encrypted-file`,
`SN_STORE_FILE=/data/session.enc`.

Each published digest is signed with cosign (keyless) and carries GitHub
attestations for build provenance and SBOMs (SPDX and CycloneDX, generated
with Syft). The build fails on any fixable HIGH or CRITICAL vulnerability
reported by Trivy.

```bash
IMAGE=ghcr.io/jatm80/mcp-standardnotes@sha256:<digest>

cosign verify "$IMAGE" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/jatm80/mcp-standardnotes/\.github/workflows/container\.yml@refs/(heads/main|tags/v.+)$'

gh attestation verify "oci://$IMAGE" --repo jatm80/mcp-standardnotes
```

To build it yourself:

```bash
docker build -t mcp-standardnotes:local .
```

## 2. Secrets

Everything secret lives in one Secret that you create (or let External
Secrets / Sealed Secrets create). It holds two keys:

| Key (default name) | Content |
|---|---|
| `tokens.json` | The HTTP tokens file: a JSON array of `{ id, sha256, scopes }`. Hashes only, never the tokens. |
| `store.key` | The 32-byte session store key (raw, base64 or hex). |

Change the key names with `secretKeys.tokens` / `secretKeys.storeKey`.

```bash
kubectl create namespace mcp

# Store key: keep a copy somewhere safe (a password manager). Losing it only
# means logging in again.
openssl rand -base64 32 > store.key

# One token per client, narrowest scopes. Each command prints the token once
# (give it to that client) and the JSON entry with its hash.
docker run --rm ghcr.io/jatm80/mcp-standardnotes:<tag> \
  dist/cli/token.js --id claude-code --scopes notes:read,notes:write,tags:read,tags:write,sync
docker run --rm ghcr.io/jatm80/mcp-standardnotes:<tag> \
  dist/cli/token.js --id n8n --scopes notes:read,tags:read
# (or from a clone: npm run token -- --id n8n --scopes notes:read,tags:read)

# Put the printed entries in a JSON array:
cat > tokens.json <<'JSON'
[
  { "id": "claude-code", "sha256": "<64 hex>", "scopes": ["notes:read", "notes:write", "tags:read", "tags:write", "sync"] },
  { "id": "n8n", "sha256": "<64 hex>", "scopes": ["notes:read", "tags:read"] }
]
JSON

kubectl -n mcp create secret generic mcp-standardnotes-secrets \
  --from-file=tokens.json --from-file=store.key
rm tokens.json store.key   # after saving the key elsewhere
```

The Secret is mounted read-only at `/run/secrets/mcp-standardnotes` with mode
`0440` (readable through the pod's `fsGroup` only). Enable encryption at rest
for Secrets in your cluster.

## 3. Install

A minimal values file:

```yaml
# values.yaml
image:
  digest: sha256:<digest>          # recommended over a tag
sn:
  email: you@example.com
existingSecret: mcp-standardnotes-secrets
persistence:
  storageClassName: encrypted-ssd  # a class that encrypts volumes at rest
networkPolicy:
  egress:
    standardNotes:
      cidrs: [<see section 6>]
```

```bash
helm upgrade --install mcp-standardnotes deploy/helm/mcp-standardnotes \
  -n mcp -f values.yaml
```

The render fails, on purpose, when: `sn.email` or `existingSecret` is empty;
`replicaCount` is above 1; the Ingress is enabled without TLS or with a host
missing from `ingress.tls`; the HTTPRoute has no `parentRefs` or
`hostnames`; both the Ingress and the HTTPRoute are enabled; NetworkPolicies
are on and no Standard Notes egress is configured; the login Job is enabled
without its Secret.

Useful values (see [`values.yaml`](../deploy/helm/mcp-standardnotes/values.yaml)
for all of them):

| Value | Default | Maps to |
|---|---|---|
| `sn.serverUrl` | `https://api.standardnotes.com` | `SN_SERVER_URL` |
| `sn.allowedHosts` | `[]` (app default) | `SN_ALLOWED_HOSTS`; list a self-hosted server here |
| `sn.certFingerprints` | `[]` | `SN_CERT_FINGERPRINT` |
| `policy.readOnly` | `false` | `SN_READ_ONLY` |
| `policy.allowPermanentDelete` | `false` | `SN_ALLOW_PERMANENT_DELETE` |
| `policy.allowTagDelete` | `false` (stricter than the local default) | `SN_ALLOW_TAG_DELETE` |
| `policy.hideProtected` | `false` | `SN_HIDE_PROTECTED` |
| `http.maxConcurrent` | `4` | `MCP_HTTP_MAX_CONCURRENT` |
| `http.rateLimitPerMin` | `120` | `MCP_RATE_LIMIT_PER_MIN` |
| `http.maxBodyBytes` | `12582912` | `MCP_HTTP_MAX_BODY_BYTES` |
| `http.allowedOrigins` | `[]` | `MCP_ALLOWED_ORIGINS` |
| `http.allowServiceHosts` | `true` | adds `<svc>`, `<svc>.<ns>`, `<svc>.<ns>.svc`, `<svc>.<ns>.svc.<clusterDomain>` to `MCP_ALLOWED_HOSTS` |
| `http.extraAllowedHosts` | `[]` | more `MCP_ALLOWED_HOSTS` entries |
| `persistence.*` | 1Gi, `ReadWriteOnce` | session PVC (`existingClaim` to bring your own) |
| `secretKeys.storeOldKey` | `""` | `SN_STORE_OLD_KEY_FILE`, only during a key rotation |

`MCP_ALLOWED_HOSTS` is derived for you: the Ingress hosts or HTTPRoute
hostnames, plus the in-cluster Service names, plus `http.extraAllowedHosts`.

## 4. Log in

### Primary: `kubectl exec` (interactive, works with 2FA)

The pod already has `SN_EMAIL` and the store settings. The image has no
shell, so call Node directly:

```bash
kubectl -n mcp exec -it deploy/mcp-standardnotes -- /nodejs/bin/node dist/cli/login.js
# prompts for the password (and the 2FA code if the account has one)

kubectl -n mcp rollout restart deploy/mcp-standardnotes
kubectl -n mcp get pods -w     # READY 1/1 once the initial sync is done
```

The password is typed into your terminal and only exists in the login
process's memory; it never reaches the cluster's API or etcd. The session is
written to `/data/session.enc` with the store key. The restart is needed
because the "re-login required" state is sticky in the running server.

Log in only while `/readyz` reports `relogin_required` (first install or an
expired session), and restart right after, so the running server cannot
persist its old session over the new one.

### Optional: the login Job (`--non-interactive`)

For automation, the chart can run `login --non-interactive` once as a Job.
The password then has to be in a Secret for the duration of the login, so
prefer `kubectl exec` when you can. Authenticator codes expire quickly: use
`kubectl exec` when the account has 2FA.

```bash
# 1. Temporary Secret with the password (and optionally a fresh 2FA code).
read -rs SN_PW
printf '%s' "$SN_PW" | kubectl -n mcp create secret generic sn-login --from-file=password=/dev/stdin
unset SN_PW

# 2. Run the Job.
helm upgrade mcp-standardnotes deploy/helm/mcp-standardnotes -n mcp -f values.yaml \
  --set loginJob.enabled=true --set loginJob.existingSecret=sn-login
kubectl -n mcp wait --for=condition=complete job/mcp-standardnotes-login --timeout=5m
kubectl -n mcp logs job/mcp-standardnotes-login

# 3. Clean up and restart.
kubectl -n mcp delete secret sn-login
helm upgrade mcp-standardnotes deploy/helm/mcp-standardnotes -n mcp -f values.yaml \
  --set loginJob.enabled=false
kubectl -n mcp rollout restart deploy/mcp-standardnotes
```

How the Job behaves:

- It uses the server's image, service account (no token), security contexts,
  store settings and NetworkPolicies. It mounts the store key but not the
  HTTP tokens file.
- `backoffLimit: 0`: a failed login is never retried, because Standard Notes
  rate-limits authentication. Fix the cause, delete the Job, and run it again.
- `ttlSecondsAfterFinished` (default 3600) deletes the finished Job and its
  logs. `activeDeadlineSeconds` (default 300) stops a stuck one.
- **The session volume is `ReadWriteOnce`.** The Job has a required pod
  affinity to the server pod (`kubernetes.io/hostname`), so it runs on the
  same node and both pods can mount the claim. The server must therefore be
  running (`replicaCount: 1`); it does not write the store while it waits for
  a login. A `ReadWriteOncePod` claim cannot be shared at all: use
  `kubectl exec` with it.
- Turn it off again after use. Job specs are immutable, so changing
  `loginJob` values while the Job still exists makes `helm upgrade` fail
  (delete the Job first). If the Job is left enabled after the TTL removed
  it, the next upgrade recreates it; without its Secret the pod cannot start
  and never contacts Standard Notes.

## 5. Expose it

Only `/mcp` is routed. `/healthz` and `/readyz` stay inside the cluster for
the kubelet. Clients send `Authorization: Bearer <token>`; see
[http-transport.md](./http-transport.md#client-setup) for Claude Code, n8n and
Hermes.

### In-cluster clients

Call `http://mcp-standardnotes.mcp.svc:8080/mcp` and allow the client's
namespace or pods in `networkPolicy.ingress.from`:

```yaml
networkPolicy:
  ingress:
    from:
      - namespaceSelector:
          matchLabels:
            kubernetes.io/metadata.name: n8n
```

### Ingress (Traefik example)

The Ingress is a standard `networking.k8s.io/v1` object; `className` and
`annotations` pass through, so any controller works. TLS is mandatory.

```yaml
ingress:
  enabled: true
  className: traefik                 # or your private/internal class
  annotations:
    traefik.ingress.kubernetes.io/router.entrypoints: websecure
    traefik.ingress.kubernetes.io/router.tls: "true"
  hosts: [notes.example.com]
  tls:
    - secretName: notes-example-tls  # e.g. issued by cert-manager
      hosts: [notes.example.com]
networkPolicy:
  ingress:
    # Default: pods labelled app.kubernetes.io/name=traefik in any namespace.
    # Narrow it to the controller's namespace:
    controller:
      namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: traefik
```

Traefik sets no request-body limit by default. ingress-nginx needs
`nginx.ingress.kubernetes.io/proxy-body-size: "12m"`. For a private
deployment use an internal ingress class or entrypoint; bearer tokens are
required either way.

### Gateway API (`HTTPRoute`)

TLS is configured on the Gateway's `HTTPS` listener; the route attaches to
it. Only core `HTTPRoute` fields are used, so Traefik, Cilium, Envoy Gateway,
Istio and other conformant implementations work.

```yaml
httpRoute:
  enabled: true
  parentRefs:
    - name: internal-gateway
      namespace: gateway-system
      sectionName: https             # must be an HTTPS listener
  hostnames: [notes.example.com]
networkPolicy:
  ingress:
    # Selector for the Gateway's data-plane pods (defaults to
    # networkPolicy.ingress.controller). Envoy Gateway example:
    gateway:
      namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: envoy-gateway-system
      podSelector:
        matchLabels:
          gateway.envoyproxy.io/owning-gateway-name: internal-gateway
```

The Gateway must allow routes from the release namespace
(`allowedRoutes.namespaces`). Request-body limits are not part of the
Gateway API, so check your implementation's default against 12 MiB.

## 6. NetworkPolicy and egress (Calico)

The chart only uses standard `networking.k8s.io/v1` NetworkPolicy, so it
works with Calico OSS and any other CNI that enforces NetworkPolicy. A CNI
that does not enforce it (for example plain flannel) silently ignores them.

Rendered policies (all pods of the release, server and login Job):

1. `<release>-default-deny`: no ingress, no egress.
2. `<release>-egress`: UDP+TCP 53 to the cluster DNS pods
   (`networkPolicy.egress.dns`, default `k8s-app=kube-dns` in `kube-system`),
   TCP 443 to `networkPolicy.egress.standardNotes.cidrs`, and any rules in
   `networkPolicy.egress.extra` verbatim.
3. `<release>-ingress` (server pods only, when there is at least one peer):
   TCP 8080 from the ingress controller (when the Ingress is enabled), the
   Gateway data plane (when the HTTPRoute is enabled) and
   `networkPolicy.ingress.from`. Kubelet probes come from the node, and
   NetworkPolicy (Calico included) always allows node-to-local-pod traffic.

Helm merges maps with your values: to replace a default selector label, set
it to `null` (for example `k8s-app: null`).

### Reaching the Standard Notes API

Standard NetworkPolicy matches IP blocks, not hostnames, and **Calico OSS has
no FQDN/domain egress rules** (those are Calico Enterprise / Cloud features).
The chart therefore ships no default public CIDR, and refuses to render until
you choose one of these:

- **Self-hosted Standard Notes in the cluster** (recommended for a tight
  policy): point `sn.serverUrl` and `sn.allowedHosts` at its `https://`
  endpoint and allow the pods that serve it with a selector. The policy
  applies to the pod the connection really goes to, so when a TLS proxy runs
  in front of the server, allow the proxy pods:

  ```yaml
  networkPolicy:
    egress:
      extra:
        - to:
            - namespaceSelector:
                matchLabels:
                  kubernetes.io/metadata.name: standardnotes
              podSelector:
                matchLabels:
                  app: standardnotes-tls-proxy
          ports:
            - protocol: TCP
              port: 443
  ```

- **Self-hosted outside the cluster**: list its address in
  `networkPolicy.egress.standardNotes.cidrs` (for example
  `[198.51.100.10/32]`).

- **The official `api.standardnotes.com`**: it sits behind Cloudflare, and its
  addresses change without notice. Either allow Cloudflare's published ranges
  (<https://www.cloudflare.com/ips/>) in `cidrs`, which is broad (any
  Cloudflare-fronted site becomes reachable on 443) and needs updating when
  Cloudflare adds ranges; or send the traffic through an egress gateway (see
  below).

- **Egress gateway**: the server does not use `HTTPS_PROXY` (its HTTP client
  connects directly), so a forward proxy is not an option. A transparent
  egress gateway works: for example a service-mesh egress gateway or Calico
  Enterprise's egress gateway, which can allow `api.standardnotes.com` by
  name. Allow the gateway pods in `networkPolicy.egress.extra` and keep
  `cidrs` empty.

If the cluster runs NodeLocal DNSCache, add its address to
`networkPolicy.egress.extra`:

```yaml
- to:
    - ipBlock:
        cidr: 169.254.20.10/32
  ports:
    - {protocol: UDP, port: 53}
    - {protocol: TCP, port: 53}
```

Without a policy match, sync fails with a connection error and `/readyz`
stays `503`. Check from the pod's events and the server logs (stderr).

## 7. Operations

### Upgrades

`helm upgrade` with a new `image.digest`. The `Recreate` strategy stops the
old pod before the new one starts, so expect a short gap (until the initial
sync completes). The session survives on the PVC.

Changing `sn.serverUrl` or `sn.email` needs a new login: the stored session
is bound to both. The pod stays up as `relogin_required` until you log in and
restart.

### Rotating HTTP tokens

The tokens file is read once at startup. Update the Secret, then restart:

```bash
kubectl -n mcp create secret generic mcp-standardnotes-secrets \
  --from-file=tokens.json --from-file=store.key --dry-run=client -o yaml \
  | kubectl -n mcp apply -f -
kubectl -n mcp rollout restart deploy/mcp-standardnotes
```

(Recreating the Secret from files needs the current `store.key`; with
External Secrets, update the source instead.)

### Rotating the store key

1. Add the new key as `store.key` and the current one as `store.old.key` in
   the Secret.
2. `helm upgrade … --set secretKeys.storeOldKey=store.old.key`. The new pod
   decrypts the session with the old key and re-encrypts it with the new one
   (log line `Session file re-encrypted with the new store key`).
3. Remove `store.old.key` from the Secret and upgrade with
   `--set secretKeys.storeOldKey=` (empty).

### Session expired

`/readyz` turns `503 relogin_required` and the logs say `re-login required`.
Log in again (section 4) and restart. Nothing retries on its own, by design.

### Backups

The session file is only useful together with the store key, and a lost
session only costs a new login. Backing up the PVC is optional; never store
the key next to it.

## Validation

The chart is checked statically in CI (`.github/workflows/helm.yml`):
`helm lint --strict` and `kubeconform -strict` (Kubernetes 1.34 schemas, and
the `HTTPRoute` schema from a pinned datreeio/CRDs-catalog commit) over every
`deploy/helm/mcp-standardnotes/ci/*-values.yaml`, plus the helm-unittest
suites in `deploy/helm/mcp-standardnotes/tests/`. To run them locally:

```bash
scripts/install-helm-tools.sh .tools      # pinned helm, helm-unittest, kubeconform (needs Go)
export PATH="$PWD/.tools/bin:$PATH" HELM_PLUGINS="$PWD/.tools/helm-plugins"
helm lint --strict deploy/helm/mcp-standardnotes -f deploy/helm/mcp-standardnotes/ci/default-values.yaml
helm unittest deploy/helm/mcp-standardnotes
```

There is no automated end-to-end test against a live cluster or a Standard
Notes server.
