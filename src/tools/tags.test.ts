import { describe, expect, it, vi } from "vitest";
import type { SnClient } from "../sn/client.js";
import { loadPolicy } from "../security/policy.js";
import { registerTagHandlers } from "./tags.js";

function fakeClient(): SnClient {
  return {
    listNotes: vi.fn(async () => []),
    stats: vi.fn(async () => ({
      notes: { total: 0, active: 0, trashed: 0 },
      tags: 0,
      byNoteType: {},
      totalTextBytes: 0,
      averageTextBytes: 0,
      largest: null,
      oldest: null,
      newest: null,
    })),
    searchNotes: vi.fn(async () => []),
    getNote: vi.fn(async () => null),
    createNote: vi.fn(async () => "11111111-1111-4111-8111-111111111111"),
    createNotesBatch: vi.fn(async () => []),
    updateNote: vi.fn(async () => undefined),
    deleteNote: vi.fn(async () => undefined),
    listTags: vi.fn(async () => []),
    getTag: vi.fn(async () => null),
    createTag: vi.fn(async () => "22222222-2222-4222-8222-222222222222"),
    updateTag: vi.fn(async () => undefined),
    deleteTag: vi.fn(async () => undefined),
    attachTag: vi.fn(async () => undefined),
    detachTag: vi.fn(async () => undefined),
    sync: vi.fn(async () => ({
      notes: 3,
      tags: 2,
      syncedAt: "2026-04-15T00:00:00Z",
    })),
  };
}

describe("tag tool input validation", () => {
  it("tags_create rejects empty title", async () => {
    const h = registerTagHandlers(fakeClient());
    await expect(h.tags_create({ title: "" })).rejects.toThrow();
  });

  it("tags_create rejects title > 256 chars", async () => {
    const h = registerTagHandlers(fakeClient());
    await expect(
      h.tags_create({ title: "x".repeat(257) }),
    ).rejects.toThrow();
  });

  it("tags_update requires uuid and title", async () => {
    const h = registerTagHandlers(fakeClient());
    await expect(
      h.tags_update({ uuid: "not-a-uuid", title: "x" }),
    ).rejects.toThrow();
  });

  it("tags_attach rejects malformed uuids", async () => {
    const h = registerTagHandlers(fakeClient());
    await expect(
      h.tags_attach({ noteUuid: "nope", tagUuid: "nope" }),
    ).rejects.toThrow();
  });

  it("tags_create triggers a post-create sync", async () => {
    const c = fakeClient();
    const h = registerTagHandlers(c);
    await h.tags_create({ title: "work" });
    expect(c.sync).toHaveBeenCalled();
  });

  it("sync returns the client's counts", async () => {
    const c = fakeClient();
    const h = registerTagHandlers(c);
    const res = await h.sync({});
    expect(res).toEqual({
      notes: 3,
      tags: 2,
      syncedAt: "2026-04-15T00:00:00Z",
    });
  });

  it("tags_create forwards an optional parent uuid to the client", async () => {
    const c = fakeClient();
    const h = registerTagHandlers(c);
    await h.tags_create({
      title: "child",
      parent: "33333333-3333-4333-8333-333333333333",
    });
    expect(c.createTag).toHaveBeenCalledWith({
      title: "child",
      parent: "33333333-3333-4333-8333-333333333333",
    });
  });

  it("tags_create rejects a malformed parent uuid", async () => {
    const h = registerTagHandlers(fakeClient());
    await expect(
      h.tags_create({ title: "child", parent: "not-a-uuid" }),
    ).rejects.toThrow();
  });

  it("tags_update accepts parent-only (re-parent without rename)", async () => {
    const c = fakeClient();
    const h = registerTagHandlers(c);
    await h.tags_update({
      uuid: "44444444-4444-4444-8444-444444444444",
      parent: "55555555-5555-4555-8555-555555555555",
    });
    expect(c.updateTag).toHaveBeenCalledWith({
      uuid: "44444444-4444-4444-8444-444444444444",
      parent: "55555555-5555-4555-8555-555555555555",
    });
  });

  it("tags_update accepts parent: null (detach from folder)", async () => {
    const c = fakeClient();
    const h = registerTagHandlers(c);
    await h.tags_update({
      uuid: "44444444-4444-4444-8444-444444444444",
      parent: null,
    });
    expect(c.updateTag).toHaveBeenCalledWith({
      uuid: "44444444-4444-4444-8444-444444444444",
      parent: null,
    });
  });

  it("tags_update requires at least one of title or parent", async () => {
    const h = registerTagHandlers(fakeClient());
    await expect(
      h.tags_update({ uuid: "44444444-4444-4444-8444-444444444444" }),
    ).rejects.toThrow(/at least one of title or parent/);
  });
});

describe("tag linking respects note protection", () => {
  const NOTE = "11111111-1111-4111-8111-111111111111";
  const TAG = "22222222-2222-4222-8222-222222222222";

  function noteWith(flags: { protected?: boolean; locked?: boolean }) {
    return {
      uuid: NOTE,
      title: "t",
      text: "b",
      createdAt: "",
      updatedAt: "",
      trashed: false,
      protected: flags.protected ?? false,
      locked: flags.locked ?? false,
      tags: [],
      noteType: "plain-text" as const,
    };
  }

  it.each([
    ["tags_attach", "attachTag", { protected: true }, /protected/],
    ["tags_attach", "attachTag", { locked: true }, /edit-locked/],
    ["tags_detach", "detachTag", { protected: true }, /protected/],
    ["tags_detach", "detachTag", { locked: true }, /edit-locked/],
  ] as const)("%s (%s) refuses a note flagged %j", async (tool, method, flags, err) => {
    const c = fakeClient();
    (c.getNote as ReturnType<typeof vi.fn>).mockResolvedValue(noteWith(flags));
    const h = registerTagHandlers(c);

    await expect(h[tool]({ noteUuid: NOTE, tagUuid: TAG })).rejects.toThrow(err);
    expect(c[method]).not.toHaveBeenCalled();
  });

  it("tags_attach still works on an ordinary note", async () => {
    const c = fakeClient();
    (c.getNote as ReturnType<typeof vi.fn>).mockResolvedValue(noteWith({}));
    const h = registerTagHandlers(c);

    await h.tags_attach({ noteUuid: NOTE, tagUuid: TAG });
    expect(c.attachTag).toHaveBeenCalledWith(NOTE, TAG);
  });
});

describe("tags_delete policy (SN_ALLOW_TAG_DELETE)", () => {
  const TAG = "22222222-2222-4222-8222-222222222222";

  it("deletes by default (keeps existing behaviour)", async () => {
    const c = fakeClient();
    await registerTagHandlers(c).tags_delete({ uuid: TAG });
    expect(c.deleteTag).toHaveBeenCalledWith(TAG);
  });

  it("refuses when SN_ALLOW_TAG_DELETE=false", async () => {
    const c = fakeClient();
    const h = registerTagHandlers(c, loadPolicy({ SN_ALLOW_TAG_DELETE: "false" }));
    await expect(h.tags_delete({ uuid: TAG })).rejects.toThrow(/SN_ALLOW_TAG_DELETE/);
    expect(c.deleteTag).not.toHaveBeenCalled();
  });
});

describe("read-only mode (SN_READ_ONLY) at handler level", () => {
  const NOTE = "11111111-1111-4111-8111-111111111111";
  const TAG = "22222222-2222-4222-8222-222222222222";
  const readOnly = loadPolicy({ SN_READ_ONLY: "true" });

  it.each([
    ["tags_create", { title: "t" }],
    ["tags_update", { uuid: TAG, title: "t" }],
    ["tags_delete", { uuid: TAG }],
    ["tags_attach", { noteUuid: NOTE, tagUuid: TAG }],
    ["tags_detach", { noteUuid: NOTE, tagUuid: TAG }],
  ] as const)("%s refuses to write", async (tool, args) => {
    const c = fakeClient();
    const h = registerTagHandlers(c, readOnly);
    await expect(h[tool](args as never)).rejects.toThrow(/read-only/);
    for (const m of ["createTag", "updateTag", "deleteTag", "attachTag", "detachTag"] as const) {
      expect(c[m]).not.toHaveBeenCalled();
    }
  });

  it("sync and reads still work", async () => {
    const h = registerTagHandlers(fakeClient(), readOnly);
    await expect(h.tags_list({})).resolves.toEqual([]);
    await expect(h.sync({})).resolves.toMatchObject({ notes: 3 });
  });
});
