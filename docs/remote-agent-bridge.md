# Exposing mcp-standardnotes to a remote agent

Earlier versions were stdio-only. Remote agents (Hermes on a VPS, n8n, a
Claude Code instance on another machine) needed a third-party stdio-to-HTTP
bridge behind a Cloudflare tunnel and MCP Portal. That workaround is
**superseded by the native Streamable HTTP transport**.

**Use [docs/http-transport.md](./http-transport.md) instead.** It covers:

- turning it on (`MCP_TRANSPORT=http`, `MCP_AUTH_TOKENS_FILE`);
- one bearer token per client, minted with `mcp-standardnotes-token`, with
  per-client scopes that decide which tools each agent sees;
- Host/Origin allowlists, size, rate and concurrency limits, and the audit log;
- client setup for Claude Code, n8n and Hermes;
- the threat model.

## Moving off the bridge

1. Mint a token per agent with the narrowest scopes it needs. Leave
   `notes:delete`, `notes:purge` and `tags:delete` out unless the agent really
   needs them. This replaces the "tools authorized" toggles of the Portal.
2. Run `mcp-standardnotes` with `MCP_TRANSPORT=http` on the machine that holds
   the keychain session. Keep it on `127.0.0.1` (the default).
3. Keep your existing TLS front (Cloudflare tunnel, reverse proxy or Ingress)
   and point it at `http://127.0.0.1:8080/mcp` in place of the bridge. Add the
   public hostname to `MCP_ALLOWED_HOSTS`. An edge auth layer such as
   Cloudflare Access can stay in front as an extra gate; the bearer token is
   still required.
4. Reconfigure the agent with the endpoint and an
   `Authorization: Bearer <token>` header, then remove the bridge.

The TLS-at-the-edge requirement is unchanged: this process does not speak TLS,
so never expose its port directly to the internet.
