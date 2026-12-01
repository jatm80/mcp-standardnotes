#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { SCOPES } from "../http/scopes.js";
import { generateToken, parseTokens, type TokenEntry } from "../http/tokens.js";

const USAGE = `Usage: mcp-standardnotes-token --id <client-name> --scopes <scope,scope,...>

Generates a bearer token for MCP_TRANSPORT=http. The token is printed once;
only its SHA-256 goes into the MCP_AUTH_TOKENS_FILE entry.

Scopes: ${SCOPES.join(", ")}`;

export function createTokenEntry(argv: string[]): {
  token: string;
  entry: TokenEntry;
} {
  let values: { id?: string; scopes?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { id: { type: "string" }, scopes: { type: "string" } },
      strict: true,
    }));
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : String(e)}\n\n${USAGE}`);
  }
  if (!values.id || !values.scopes) throw new Error(USAGE);
  const { token, sha256 } = generateToken();
  const scopes = values.scopes
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  // Reuse the server's own validation so the CLI never emits an entry the
  // server would refuse.
  const [entry] = parseTokens([{ id: values.id, sha256, scopes }]);
  return { token, entry: entry as TokenEntry };
}

function main(): void {
  const { token, entry } = createTokenEntry(process.argv.slice(2));
  process.stdout.write(
    `Bearer token for "${entry.id}" (shown once, store it in the client's secret store):\n\n` +
      `  ${token}\n\n` +
      `Add this entry to the JSON array in MCP_AUTH_TOKENS_FILE:\n\n` +
      `  ${JSON.stringify(entry)}\n`,
  );
}

const isMain = (() => {
  try {
    // realpath: npm installs bins as symlinks.
    return (
      realpathSync(fileURLToPath(import.meta.url)) ===
      realpathSync(process.argv[1] ?? "")
    );
  } catch {
    return false;
  }
})();
if (isMain) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
