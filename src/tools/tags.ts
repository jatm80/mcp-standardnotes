import { z } from "zod";
import { assertWritable, loadPolicy, type Policy } from "../security/policy.js";
import type { SnClient } from "../sn/client.js";
import { refuseWrite } from "./notes.js";

export const uuidSchema = z.string().uuid();

const titleSchema = z.string().min(1).max(256);

export const tagsListInput = z.object({});

export const tagsGetInput = z.object({ uuid: uuidSchema });

export const tagsCreateInput = z.object({
  title: titleSchema,
  parent: uuidSchema
    .optional()
    .describe("Optional parent tag UUID (nests the new tag under it)"),
});

export const tagsUpdateInput = z
  .object({
    uuid: uuidSchema,
    title: titleSchema.optional(),
    // `null` moves the tag back to the top level; omit to leave the parent
    // link untouched.
    parent: uuidSchema
      .nullable()
      .optional()
      .describe(
        "Set to a tag UUID to re-parent, or null to detach from the current parent",
      ),
  })
  .refine((v) => v.title !== undefined || v.parent !== undefined, {
    message: "provide at least one of title or parent",
  });

export const tagsDeleteInput = z.object({ uuid: uuidSchema });

export const tagsAttachInput = z.object({
  noteUuid: uuidSchema,
  tagUuid: uuidSchema,
});

export const tagsDetachInput = tagsAttachInput;

export const syncInput = z.object({});

export function registerTagHandlers(
  client: SnClient,
  policy: Policy = loadPolicy({}),
) {
  // Linking a tag rewrites the tag, not the note, but the user's protected /
  // edit-lock flags still mean "do not touch this note via MCP".
  const assertNoteLinkable = async (noteUuid: string, op: string) => {
    const note = await client.getNote(noteUuid);
    if (note && (note.protected || note.locked)) refuseWrite(note, op);
  };

  return {
    tags_list: async (raw: unknown) => {
      tagsListInput.parse(raw ?? {});
      return client.listTags();
    },
    tags_get: async (raw: unknown) => {
      const { uuid } = tagsGetInput.parse(raw);
      const tag = await client.getTag(uuid);
      if (!tag) throw new Error(`Tag ${uuid} not found`);
      return tag;
    },
    tags_create: async (raw: unknown) => {
      assertWritable(policy, "tags_create");
      const args = tagsCreateInput.parse(raw);
      const uuid = await client.createTag(args);
      await client.sync();
      return { uuid };
    },
    tags_update: async (raw: unknown) => {
      assertWritable(policy, "tags_update");
      const args = tagsUpdateInput.parse(raw);
      await client.updateTag(args);
      await client.sync();
      return { ok: true };
    },
    tags_delete: async (raw: unknown) => {
      assertWritable(policy, "tags_delete");
      const { uuid } = tagsDeleteInput.parse(raw);
      if (!policy.allowTagDelete) {
        throw new Error(
          "Tag deletion is disabled on this server (tags have no trash, so " +
            "deletion is permanent). Set SN_ALLOW_TAG_DELETE=true to enable it.",
        );
      }
      await client.deleteTag(uuid);
      await client.sync();
      return { ok: true };
    },
    tags_attach: async (raw: unknown) => {
      assertWritable(policy, "tags_attach");
      const { noteUuid, tagUuid } = tagsAttachInput.parse(raw);
      await assertNoteLinkable(noteUuid, "attach a tag to it");
      await client.attachTag(noteUuid, tagUuid);
      await client.sync();
      return { ok: true };
    },
    tags_detach: async (raw: unknown) => {
      assertWritable(policy, "tags_detach");
      const { noteUuid, tagUuid } = tagsDetachInput.parse(raw);
      await assertNoteLinkable(noteUuid, "detach a tag from it");
      await client.detachTag(noteUuid, tagUuid);
      await client.sync();
      return { ok: true };
    },
    sync: async (raw: unknown) => {
      syncInput.parse(raw ?? {});
      return client.sync();
    },
  };
}

export type TagHandlers = ReturnType<typeof registerTagHandlers>;
