// U8 — list tools: read the member's lists, create, edit, delete, add, remove, reorder, like.
// Plan: docs/plans/2026-11-26-2306-feat-mcp-member-sign-in-and-parity-plan.md (U8).
// Every tool calls /api/v1/me/lists/**, which runs the same cores as the
// website's list forms (src/lib/api/list-core.ts).

import { z } from "zod";
import { json, OVERWRITES, PUBLISHES, READ, WRITE, type MemberToolContext, type ToolMeta } from "./context.js";

export const LIST_TOOL_META: Record<string, ToolMeta> = {
  kineticist_get_my_lists: { title: "Get your lists", ...READ },
  kineticist_create_list: { title: "Create a list", ...WRITE, ...PUBLISHES },
  kineticist_update_list: { title: "Edit a list", ...WRITE, ...OVERWRITES, ...PUBLISHES, idempotentHint: true },
  kineticist_delete_list: { title: "Delete a list", ...WRITE, destructiveHint: true, idempotentHint: true },
  kineticist_add_to_list: { title: "Add to a list", ...WRITE, ...PUBLISHES, idempotentHint: true },
  kineticist_remove_from_list: { title: "Remove from a list", ...WRITE, destructiveHint: true, idempotentHint: true },
  kineticist_edit_list_item: { title: "Edit a list item", ...WRITE, ...OVERWRITES, ...PUBLISHES, idempotentHint: true },
  kineticist_toggle_list_like: { title: "Like or unlike a list", ...WRITE, ...PUBLISHES },
};

const LIST_ID = z.string().uuid().describe("The list's id (from kineticist_get_my_lists).");

const ENTITY_ID = z
  .string()
  .min(1)
  .max(100)
  .describe(
    "What to put in the list: a game id (gm_… or the bare UUID), a location id (loc_…), a Hype Index theme id (hyp_…), or a community item id, matching the list's type.",
  );

export function registerListTools(ctx: MemberToolContext): void {
  const { tool, api, writeNote, NotFoundError } = ctx;
  const base = "/api/v1/me/lists";
  const jsonInit = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  /** Entity ids go as the API wants them: game ids bare, the rest as given. */
  const entityId = (id: string) => ctx.stripGamePrefix(id);

  tool(
    "kineticist_get_my_lists",
    `Get the signed-in member's lists with their items, private lists included. This is the same set as the Lists tab on their own profile, so it includes the system lists (Want to Play, Want to Own, Favorites and Following; each has is_system true and changes through the favorite, ownership and follow tools, not the list tools). Without listId, every list comes back with its first 10 items (items_truncated says when there are more). With listId, that one list comes back with every item and its body text. Each list and item carries its kineticist.com page url; each item has an item_id (use it to edit or remove the item) and its position in the list.`,
    { listId: LIST_ID.optional() },
    async (args) => {
      const data = args.listId ? await api(`${base}/${args.listId}`) : await api(base);
      return json(data);
    },
  );

  tool(
    "kineticist_create_list",
    `Create a list, optionally with items already in it. entityType decides what the list holds and defaults to game; items are ids of that type (games as gm_… or bare UUIDs) with an optional note each, up to 500. A list can have up to 50 per member; over the limit the call is refused and says so. Returns the list's id, slug and kineticist.com url. Public by default; pass isPublic false for a private list. ${writeNote}`,
    {
      title: z.string().min(1).max(100).describe("The list's title (up to 100 characters)."),
      description: z.string().max(500).optional().describe("A short description (up to 500 characters)."),
      body: z.string().max(5000).optional().describe("Longer text shown on the list page (up to 5,000 characters)."),
      entityType: z.enum(["game", "location", "hype_theme", "promoter_item"]).optional().describe("What the list holds. Default game."),
      listType: z.enum(["ranked", "collection"]).optional().describe("ranked shows numbers in order; collection (the default) doesn't."),
      isPublic: z.boolean().optional().describe("Default true. false makes it private to the member."),
      items: z
        .array(z.object({ id: ENTITY_ID, note: z.string().max(500).optional().describe("A note shown with this item.") }))
        .max(500)
        .optional()
        .describe("Items to add, in order."),
    },
    async (args) => {
      const items = args.items?.map((i) => ({ id: entityId(i.id), ...(i.note ? { note: i.note } : {}) }));
      const data = await api(
        base,
        jsonInit("POST", {
          title: args.title,
          description: args.description,
          body: args.body,
          entity_type: args.entityType,
          list_type: args.listType,
          is_public: args.isPublic,
          items,
        }),
      );
      return json(data);
    },
  );

  tool(
    "kineticist_update_list",
    `Edit one of the member's lists: its title, description, body text, ranked or collection type, or whether it is public. Send only what changes. Changing the title also changes the list's url (the answer carries the new one). The system lists (Want to Play and the others) can't change title or type. ${writeNote}`,
    {
      listId: LIST_ID,
      title: z.string().min(1).max(100).optional(),
      description: z.string().max(500).optional().describe("Send an empty string to clear it."),
      body: z.string().max(5000).optional().describe("Send an empty string to clear it."),
      listType: z.enum(["ranked", "collection"]).optional(),
      isPublic: z.boolean().optional(),
    },
    async (args) => {
      const data = await api(
        `${base}/${args.listId}`,
        jsonInit("PATCH", {
          title: args.title,
          description: args.description,
          body: args.body,
          list_type: args.listType,
          is_public: args.isPublic,
        }),
      );
      return json(data);
    },
  );

  tool(
    "kineticist_delete_list",
    `Delete one of the member's lists and everything in it. This can't be undone and the list's page stops existing. The system lists (Want to Play and the others) can't be deleted. Confirm with the member before calling. Needs the member signed in to Kineticist from this app; an API key can't delete. ${writeNote}`,
    { listId: LIST_ID },
    async (args) => json(await api(`${base}/${args.listId}`, { method: "DELETE" })),
  );

  tool(
    "kineticist_add_to_list",
    `Add one item to the end of one of the member's lists, with an optional note. The id must be the kind the list holds (a games list takes games). Adding something already on the list changes nothing and the answer says so. A list holds up to 500 items. Can't be used on the system lists (Want to Play, Want to Own, Favorites, Following). ${writeNote}`,
    {
      listId: LIST_ID,
      id: ENTITY_ID,
      note: z.string().max(500).optional().describe("A note shown with this item (up to 500 characters)."),
    },
    async (args) => json(await api(`${base}/${args.listId}/items`, jsonInit("POST", { id: entityId(args.id), note: args.note }))),
  );

  tool(
    "kineticist_remove_from_list",
    `Take one item off one of the member's lists. Give itemId (from kineticist_get_my_lists), or give id, the game, location, theme or community item itself. An item that isn't on the list changes nothing and the answer says so. The thing itself isn't deleted from Kineticist. Can't be used on the system lists. Needs the member signed in to Kineticist from this app; an API key can't delete. ${writeNote}`,
    {
      listId: LIST_ID,
      itemId: z.string().uuid().optional().describe("The list item's id (item_id in the list)."),
      id: ENTITY_ID.optional().describe("The game, location, theme or community item to take off, instead of itemId."),
    },
    async (args) => {
      if (args.itemId) return json(await api(`${base}/${args.listId}/items/${args.itemId}`, { method: "DELETE" }));
      if (!args.id) throw new Error("Give itemId, or id (the thing to take off the list).");
      return json(await api(`${base}/${args.listId}/items?${ctx.query({ id: entityId(args.id) })}`, { method: "DELETE" }));
    },
  );

  tool(
    "kineticist_edit_list_item",
    `Edit one item in one of the member's lists: change its note (an empty string clears it) and/or move it to a new position. Position is 1-based, so 1 puts it first; the other items shift to make room, and a number past the end puts it last. Get itemId from kineticist_get_my_lists. ${writeNote}`,
    {
      listId: LIST_ID,
      itemId: z.string().uuid().describe("The list item's id (item_id in the list)."),
      note: z.string().max(500).optional().describe("The new note; an empty string removes it."),
      position: z.number().int().min(1).optional().describe("Where the item goes in the list, 1 = first."),
    },
    async (args) => {
      if (args.note === undefined && args.position === undefined) {
        throw new Error("Give note, position, or both.");
      }
      return json(
        await api(`${base}/${args.listId}/items/${args.itemId}`, jsonInit("PATCH", { note: args.note, position: args.position })),
      );
    },
  );

  tool(
    "kineticist_toggle_list_like",
    `Like a list, or unlike it if the member already liked it. Works on any public list (anyone's) and on the member's own. Returns { liked, likes_count }. A private list that isn't the member's is reported as not found. ${writeNote}`,
    { listId: LIST_ID },
    async (args) => {
      try {
        return json(await api(`${base}/${args.listId}/like`, { method: "POST" }));
      } catch (err) {
        if (err instanceof NotFoundError) throw new NotFoundError(`${err.message} It may be private or deleted.`);
        throw err;
      }
    },
  );
}
