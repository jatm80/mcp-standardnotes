import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { logger } from "./security/logger.js";
import { loadPolicy, type Policy } from "./security/policy.js";
import { createClientFromSession, type SnClient } from "./sn/client.js";
import { resolveServerUrl } from "./sn/serverUrl.js";
import {
  createInput,
  createManyInput,
  deleteInput,
  getInput,
  listInput,
  registerNoteHandlers,
  searchInput,
  statsInput,
  updateInput,
} from "./tools/notes.js";
import {
  registerTagHandlers,
  syncInput,
  tagsAttachInput,
  tagsCreateInput,
  tagsDeleteInput,
  tagsDetachInput,
  tagsGetInput,
  tagsListInput,
  tagsUpdateInput,
} from "./tools/tags.js";

const require = createRequire(import.meta.url);
const { version: PKG_VERSION } = require("../package.json") as {
  version: string;
};

function requiredEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

/**
 * Builds the MCP server with the tools the policy allows. Under
 * SN_READ_ONLY only read tools are registered, so write tools never appear in
 * tools/list; the handlers refuse writes as well (defence in depth).
 */
export function buildMcpServer(client: SnClient, policy: Policy): McpServer {
  const h = registerNoteHandlers(client, policy);
  const t = registerTagHandlers(client, policy);

  const server = new McpServer({
    name: "mcp-standardnotes",
    version: PKG_VERSION,
  });

  const wrap =
    <T>(fn: (raw: T) => Promise<unknown>) =>
    async (args: T) => {
      const result = await fn(args);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      };
    };

  const tool = (
    name: string,
    kind: "read" | "write",
    description: string,
    shape: z.ZodRawShape,
    handler: ReturnType<typeof wrap<unknown>>,
  ): void => {
    if (kind === "write" && policy.readOnly) return;
    if (name === "tags_delete" && !policy.allowTagDelete) return;
    server.tool(name, description, shape, handler);
  };

  tool(
    "notes_list",
    "read",
    "List notes (decrypted locally). Returns uuid/title/updatedAt/preview. Optional `tag` filters by tag UUID or title; set `includeDescendants: true` to also include notes filed under any child/grandchild tag (SN folder behavior).",
    listInput.shape,
    wrap(h.notes_list),
  );
  tool(
    "notes_stats",
    "read",
    "Vault statistics: counts (total/active/trashed/protected), tags, byNoteType, sizes, oldest/newest/largest note. Protected notes are only counted.",
    statsInput.shape,
    wrap(h.notes_stats),
  );
  tool(
    "notes_search",
    "read",
    "Full-text search across decrypted notes.",
    searchInput.shape,
    wrap(h.notes_search),
  );
  tool(
    "notes_get",
    "read",
    "Fetch a single note's full content by UUID.",
    getInput.shape,
    wrap(h.notes_get),
  );
  tool(
    "notes_create",
    "write",
    "Create a new note.",
    createInput.shape,
    wrap(h.notes_create),
  );
  tool(
    "notes_create_many",
    "write",
    "Create up to 50 notes in a single sync push. Returns the list of created uuid+title.",
    createManyInput.shape,
    wrap(h.notes_create_many),
  );
  tool(
    "notes_update",
    "write",
    "Update an existing note by UUID.",
    updateInput._def.schema.shape,
    wrap(h.notes_update),
  );
  tool(
    "notes_delete",
    "write",
    "Trash a note. permanent=true purges irreversibly and is refused unless the operator set SN_ALLOW_PERMANENT_DELETE=true.",
    deleteInput.shape,
    wrap(h.notes_delete),
  );
  tool(
    "tags_list",
    "read",
    "List all tags (uuid, title, updatedAt, noteCount, parentUuid).",
    tagsListInput.shape,
    wrap(t.tags_list),
  );
  tool(
    "tags_get",
    "read",
    "Fetch a single tag (title, linked note UUIDs, parentUuid) by UUID.",
    tagsGetInput.shape,
    wrap(t.tags_get),
  );
  tool(
    "tags_create",
    "write",
    "Create a new tag. Pass `parent` (tag UUID) to nest it under a folder.",
    tagsCreateInput.shape,
    wrap(t.tags_create),
  );
  tool(
    "tags_update",
    "write",
    "Rename a tag and/or move it in the folder hierarchy. `parent`: tag UUID to re-parent, null to detach, omit to leave unchanged.",
    tagsUpdateInput._def.schema.shape,
    wrap(t.tags_update),
  );
  tool(
    "tags_delete",
    "write",
    "Delete a tag (permanent — tags have no trash state).",
    tagsDeleteInput.shape,
    wrap(t.tags_delete),
  );
  tool(
    "tags_attach",
    "write",
    "Attach an existing tag to a note.",
    tagsAttachInput.shape,
    wrap(t.tags_attach),
  );
  tool(
    "tags_detach",
    "write",
    "Remove a tag from a note.",
    tagsDetachInput.shape,
    wrap(t.tags_detach),
  );
  tool(
    "sync",
    "read",
    "Force a full sync with the server. Returns decrypted note/tag counts.",
    syncInput.shape,
    wrap(t.sync),
  );

  return server;
}

export async function startServer(): Promise<void> {
  const serverUrl = resolveServerUrl();
  const policy = loadPolicy();
  const email = requiredEnv("SN_EMAIL");

  const client = await createClientFromSession({ serverUrl, email });
  const server = buildMcpServer(client, policy);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("MCP StandardNotes ready on stdio", {
    readOnly: policy.readOnly,
    allowPermanentDelete: policy.allowPermanentDelete,
    allowTagDelete: policy.allowTagDelete,
    hideProtected: policy.hideProtected,
  });
}
