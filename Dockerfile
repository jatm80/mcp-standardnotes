# syntax=docker/dockerfile:1
#
# mcp-standardnotes container image: Streamable HTTP mode with the
# encrypted-file credential store. See docs/kubernetes.md.
#
# Both base images are pinned by digest (multi-arch index digests) directly in
# the FROM lines, where Dependabot can bump them.

# The output is plain JavaScript (no native modules once keytar is left out),
# so both Node stages run on the build platform and the result is copied into
# each target platform's runtime image.

FROM --platform=$BUILDPLATFORM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build
WORKDIR /src
COPY package.json package-lock.json ./
# Only tsc is needed: no dependency install scripts run.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
# dump-note prints decrypted notes to stdout: a local debugging CLI that never
# ships in the image.
RUN npm run build \
 && rm -f dist/cli/dump-note.* \
 && find dist -name '*.map' -delete

FROM --platform=$BUILDPLATFORM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS deps
WORKDIR /src
COPY package.json package-lock.json ./
# Production dependencies only; --omit=optional drops keytar (no keychain in a
# container: the encrypted-file store is used instead).
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund

# Distroless: no shell, no package manager, UID 65532. Debian 13: the debian12
# variant still ships a libssl3 with fixable HIGH/CRITICAL CVEs.
FROM gcr.io/distroless/nodejs22-debian13:nonroot@sha256:c73ddeb03e1dc2d579aa111c83d6699c6b8b487e35c0c631d4a3a20229fc25ee
LABEL org.opencontainers.image.source="https://github.com/jatm80/mcp-standardnotes" \
      org.opencontainers.image.description="MCP server for an end-to-end encrypted Standard Notes vault (Streamable HTTP)" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
# Owned by root and not writable by the runtime user.
COPY --from=deps /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY package.json ./
ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    MCP_HTTP_HOST=0.0.0.0 \
    MCP_HTTP_PORT=8080 \
    SN_CREDENTIAL_STORE=encrypted-file \
    SN_STORE_FILE=/data/session.enc
USER 65532:65532
EXPOSE 8080
# The distroless entrypoint is /nodejs/bin/node.
CMD ["dist/index.js"]
