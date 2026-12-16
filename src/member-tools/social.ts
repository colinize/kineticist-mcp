// U9 — social, file and settings tools: comments, likes, hype ratings, wider favorites, file download links, profile settings, own photos.
// Plan: docs/plans/2026-11-26-2306-feat-mcp-member-sign-in-and-parity-plan.md (U9).
//
// Every tool calls a keyed /api/v1 route in process (src/app/api/mcp/local-fetch.ts),
// which runs the same code the website's actions run, as the signed-in member.

import { z } from "zod";
import { json, OVERWRITES, PUBLISHES, READ, WRITE, type MemberToolContext, type ToolMeta } from "./context.js";

export const SOCIAL_TOOL_META: Record<string, ToolMeta> = {
  kineticist_post_comment: { title: "Post a comment", ...WRITE, ...PUBLISHES },
  kineticist_edit_comment: { title: "Edit your comment", ...WRITE, ...OVERWRITES, ...PUBLISHES, idempotentHint: true },
  kineticist_delete_comment: { title: "Delete your comment", ...WRITE, destructiveHint: true, idempotentHint: true },
  kineticist_react_to_comment: { title: "React to a comment", ...WRITE, ...PUBLISHES },
  kineticist_get_page_comments: { title: "Get the comments on a page", ...READ },
  kineticist_report_comment: { title: "Report a comment", ...WRITE, ...PUBLISHES },
  kineticist_set_creator_item_like: { title: "Like or unlike a creator episode or video", ...WRITE, ...PUBLISHES, idempotentHint: true },
  // A member rates a theme once and can't change it.
  kineticist_rate_hype_theme: { title: "Rate a Hype Index theme", ...WRITE, ...OVERWRITES, ...PUBLISHES },
  kineticist_toggle_favorite_place_or_theme: { title: "Favorite a pinball location or Hype Index theme", ...WRITE },
  // Not read-only: each link counts a download and spends the member's 20-an-hour allowance.
  kineticist_get_file_download_link: { title: "Get a file download link", ...WRITE },
  kineticist_get_my_settings: { title: "Get your profile settings", ...READ },
  kineticist_update_profile_settings: { title: "Change your profile settings", ...WRITE, ...OVERWRITES, ...PUBLISHES, idempotentHint: true },
  kineticist_delete_my_photo: { title: "Delete your photo", ...WRITE, destructiveHint: true, idempotentHint: true },
  kineticist_get_page_photos: { title: "Get the photos on a page", ...READ },
  kineticist_report_photo: { title: "Report a photo", ...WRITE, ...PUBLISHES },
};

/** The last part of a page link ("https://www.kineticist.com/locations/the-pinball-lounge"), or the text unchanged when it is already a slug. */
export function slugFromLinkOrSlug(value: string): string {
  const text = value.trim();
  if (!/^https?:\/\//i.test(text)) return text.replace(/^\/+|\/+$/g, "").split("/").pop() ?? text;
  try {
    const parts = new URL(text).pathname.split("/").filter(Boolean);
    return decodeURIComponent(parts[parts.length - 1] ?? "");
  } catch {
    // no-silent-failure: an unparseable link is passed on as typed; the API answers "not found" for it.
    return text;
  }
}

/** A UUID with or without a type prefix ("loc_<uuid>"). */
const stripTypePrefix = (id: string): string => id.replace(/^[a-z]{2,4}_/, "");

const jsonHeaders = { "Content-Type": "application/json" };

export function registerSocialTools(ctx: MemberToolContext): void {
  const { tool, api, writeNote, stripGamePrefix, gameIdSchema } = ctx;

  const post = (path: string, body: Record<string, unknown>) =>
    api(path, { method: "POST", headers: jsonHeaders, body: JSON.stringify(body) });

  // ---- Comments ----

  tool(
    "kineticist_post_comment",
    `Post a comment as the signed-in member, on a news article (postSlug or postId), a list (listId) or a creator episode or video (promoterItemId). Give exactly one of those. Pass parentId to reply to a top-level comment in the same thread (replies to replies are not supported). It posts in the same moderation state as a comment typed on the website, and the member can post 10 comments an hour. Returns the new comment's id, which edit, delete, react and report tools take. ${writeNote}`,
    {
      postSlug: z.string().min(1).max(300).optional().describe("A news article: the last part of its page link, or the whole link."),
      postId: z.string().uuid().optional().describe("A news article id."),
      listId: z.string().uuid().optional().describe("A public list (or the member's own) by id."),
      promoterItemId: z.string().uuid().optional().describe("A creator episode or video by id."),
      body: z.string().min(1).max(2000).describe("The comment text (up to 2000 characters)."),
      parentId: z.string().uuid().optional().describe("The top-level comment to reply to."),
    },
    async (args) => {
      const { postSlug, ...rest } = args;
      const data = await post("/api/v1/me/comments", {
        action: "create",
        ...rest,
        ...(postSlug ? { postSlug: slugFromLinkOrSlug(postSlug) } : {}),
      });
      return json(data);
    },
  );

  tool(
    "kineticist_edit_comment",
    `Change the text of one of the member's own comments. Only possible for 15 minutes after posting, and not while the comment is under review. Someone else's comment answers not found. ${writeNote}`,
    {
      commentId: z.string().uuid().describe("The comment's id, from kineticist_get_page_comments."),
      body: z.string().min(1).max(2000).describe("The new text."),
    },
    async (args) => json(await post("/api/v1/me/comments", { action: "edit", ...args })),
  );

  tool(
    "kineticist_delete_comment",
    `Delete one of the member's own comments. The comment disappears from the page; this cannot be undone. Someone else's comment answers not found. Needs the member signed in to Kineticist from this app; an API key can't delete. ${writeNote}`,
    { commentId: z.string().uuid().describe("The comment's id.") },
    async (args) => json(await post("/api/v1/me/comments", { action: "delete", ...args })),
  );

  tool(
    "kineticist_react_to_comment",
    `React to a comment with an emoji as the member. Calling it again with the same emoji removes the reaction. Returns reacted: true when it was added. ${writeNote}`,
    {
      commentId: z.string().uuid().describe("The comment's id, from kineticist_get_page_comments."),
      emoji: z.enum(["👍", "❤️", "😂", "😮", "🔥"]).describe("One of the five reactions."),
    },
    async (args) => json(await post("/api/v1/me/comments", { action: "react", ...args })),
  );

  tool(
    "kineticist_get_page_comments",
    "Get the comments on a news article (postSlug or postId), a list (listId) or a creator episode or video (promoterItemId), as the page shows them. Give exactly one. Each comment has its id (which the reply, react and report tools take), parent_id for a reply, the author's username and name, the text, when it was posted, and yours: true for the member's own. Newest thread first, each reply after its parent, up to 200. Read-only.",
    {
      postSlug: z.string().min(1).max(300).optional().describe("The article's page link (https://www.kineticist.com/news/...) or its slug."),
      postId: z.string().uuid().optional(),
      listId: z.string().uuid().optional(),
      promoterItemId: z.string().uuid().optional().describe("The episode or video id."),
    },
    async (args) => {
      const params = new URLSearchParams();
      if (args.postSlug) params.set("postSlug", slugFromLinkOrSlug(args.postSlug));
      if (args.postId) params.set("postId", args.postId);
      if (args.listId) params.set("listId", args.listId);
      if (args.promoterItemId) params.set("promoterItemId", args.promoterItemId);
      return json(await api(`/api/v1/me/comments?${params}`));
    },
  );

  tool(
    "kineticist_report_comment",
    `Report a comment to the Kineticist editors as the member. The comment goes into review. A member can report a comment once. ${writeNote}`,
    {
      commentId: z.string().uuid().describe("The comment's id, from kineticist_get_page_comments."),
      reason: z.enum(["spam", "harassment", "misinformation", "other"]),
      details: z.string().max(500).optional().describe("Optional detail for the editors."),
    },
    async (args) => json(await post("/api/v1/me/comments", { action: "report", ...args })),
  );

  // ---- Likes and ratings ----

  tool(
    "kineticist_set_creator_item_like",
    `Like or unlike a creator episode or video (a Pinball Media & Creators item) as the member. liked defaults to true; liking twice changes nothing. ${writeNote}`,
    {
      promoterItemId: z.string().uuid().describe("The episode or video id."),
      liked: z.boolean().optional().describe("true to like (default), false to remove the like."),
    },
    async (args) => json(await post("/api/v1/me/likes", { promoterItemId: args.promoterItemId, liked: args.liked ?? true })),
  );

  tool(
    "kineticist_rate_hype_theme",
    `Rate a Hype Index theme from 1 to 100 as the member, the same rating the theme page takes. Give the theme's page link or slug (hypeSlug) or its id. A member rates a theme once, and a theme that has become a real game is closed to ratings. ${writeNote}`,
    {
      hypeSlug: z.string().min(1).max(300).optional().describe("The theme's page link (https://www.kineticist.com/hype/...) or its slug."),
      hypeIndexId: z.string().min(1).max(60).optional().describe("The theme's id, with or without its hyp_ prefix."),
      score: z.number().int().min(1).max(100).describe("1 to 100."),
    },
    async (args) => {
      if (!args.hypeSlug && !args.hypeIndexId) throw new Error("Provide hypeSlug (the theme's page link) or hypeIndexId.");
      const data = await post("/api/v1/me/hype-ratings", {
        score: args.score,
        ...(args.hypeIndexId ? { hypeIndexId: stripTypePrefix(args.hypeIndexId) } : {}),
        ...(args.hypeSlug && !args.hypeIndexId ? { hypeSlug: slugFromLinkOrSlug(args.hypeSlug) } : {}),
      });
      return json(data);
    },
  );

  tool(
    "kineticist_toggle_favorite_place_or_theme",
    `Favorite or unfavorite a pinball location or a Hype Index theme as the member, the same heart as on its page. Give the page link or slug (slug), or the id. Calling twice removes it. For a game or a creator, use kineticist_toggle_favorite. Returns { success, favorited }. ${writeNote}`,
    {
      kind: z.enum(["location", "hype_theme"]).describe("A pinball location, or a Hype Index theme."),
      slug: z.string().min(1).max(300).optional().describe("The page link or its last part, e.g. https://www.kineticist.com/locations/the-lounge."),
      id: z.string().min(1).max(60).optional().describe("The id, with or without its prefix."),
    },
    async (args) => {
      if (!args.slug && !args.id) throw new Error("Provide slug (the page link) or id.");
      const res = (await post("/api/v1/me/actions", {
        handler: "toggleFavorite",
        entityType: args.kind,
        ...(args.id ? { entityId: stripTypePrefix(args.id) } : { entitySlug: slugFromLinkOrSlug(args.slug as string) }),
      })) as { success?: boolean; error?: string };
      if (res && res.success === false) throw new Error(res.error ?? "Could not save the favorite.");
      return json(res);
    },
  );

  // ---- Files ----

  tool(
    "kineticist_get_file_download_link",
    `Get a download link for a game's file (manual, schematic, ROM, parts list), as the signed-in member. The link is signed and works for about 5 minutes; fetch it right away. A member can request 20 file links an hour. Find file ids with list_game_files. Returns the file's name, format, size, the link (download_url) and how long it lasts (expires_in, seconds).`,
    {
      gameId: gameIdSchema.describe("The game: its slug (as list_game_files and get_my_downloads give it) or its id, with or without the gm_ prefix."),
      fileId: z.string().min(1).max(60).describe("The file id from list_game_files, with or without its fil_ prefix."),
    },
    async (args) => {
      const data = await api(`/api/v1/games/${encodeURIComponent(stripGamePrefix(args.gameId))}/files/${encodeURIComponent(stripTypePrefix(args.fileId))}`);
      return json(data);
    },
  );

  // ---- Settings ----

  tool(
    "kineticist_get_my_settings",
    "Get the signed-in member's profile settings, as the Settings page shows them: name, bio, location, website, pronouns, username, whether the profile is public (a private profile is a 404 to signed-out visitors), whether the Events tab shows, whether comment replies email them, and their pinned games. Read-only. Never returns keys or email addresses.",
    {},
    async () => json(await api("/api/v1/me/settings")),
  );

  tool(
    "kineticist_update_profile_settings",
    `Change the signed-in member's profile settings. Send only what should change: firstName, lastName, bio (up to 500 characters), location, website, pronouns; profileIsPublic (false makes the profile private); eventsVisibility ("public" or "private"); commentsEmailReplies (email me when someone replies); pinnedGameIds (up to 4 game ids in order, replacing the current pins; [] clears them). Username and password changes are on the website only. Returns the settings as saved. ${writeNote}`,
    {
      firstName: z.string().max(100).optional(),
      lastName: z.string().max(100).optional(),
      bio: z.string().max(500).optional(),
      location: z.string().max(100).optional(),
      website: z.string().max(200).optional(),
      pronouns: z.string().max(40).optional(),
      profileIsPublic: z.boolean().optional(),
      eventsVisibility: z.enum(["public", "private"]).optional(),
      commentsEmailReplies: z.boolean().optional(),
      pinnedGameIds: z.array(gameIdSchema).max(4).optional(),
    },
    async (args) => {
      const { pinnedGameIds, ...rest } = args;
      const body: Record<string, unknown> = { ...rest };
      if (pinnedGameIds) body.pinnedGameIds = pinnedGameIds.map(stripGamePrefix);
      if (Object.keys(body).length === 0) throw new Error("Send at least one setting to change.");
      const data = await api("/api/v1/me/settings", { method: "PATCH", headers: jsonHeaders, body: JSON.stringify(body) });
      return json(data);
    },
  );

  // ---- Photos ----

  tool(
    "kineticist_delete_my_photo",
    `Delete one of the member's own photos from a game page (kind "game") or a location page (kind "location"). The photo comes down and its file is removed; this cannot be undone. Someone else's photo answers not found. Needs the member signed in to Kineticist from this app; an API key can't delete. ${writeNote}`,
    {
      photoId: z.string().min(1).max(60).describe("The photo's id, from kineticist_get_page_photos."),
      kind: z.enum(["game", "location"]).describe("Which kind of page the photo is on."),
    },
    async (args) =>
      json(
        await api(`/api/v1/me/photos/${encodeURIComponent(args.photoId)}?kind=${args.kind}`, { method: "DELETE" }),
      ),
  );

  tool(
    "kineticist_get_page_photos",
    "Get the photos on a game page (kind \"game\") or a location page (kind \"location\"), as the page shows them. Give the page's link or slug, or its id, as page. Each photo has its id (which kineticist_report_photo takes), the image link, its caption, source (\"member\" for a member's upload, \"catalog\" for one that came with the page), the uploader's username, the edition a game photo shows when known, and yours: true for the member's own. Up to 200. Read-only.",
    {
      kind: z.enum(["game", "location"]),
      page: z.string().min(1).max(300).describe("The page link (https://www.kineticist.com/games/pinball/... or /locations/...), its slug, or its id."),
    },
    async (args) => {
      const params = new URLSearchParams({ kind: args.kind, page: slugFromLinkOrSlug(args.page) });
      return json(await api(`/api/v1/me/photos?${params}`));
    },
  );

  tool(
    "kineticist_report_photo",
    `Report a photo on a game page (kind "game") or a location page (kind "location") to the Kineticist editors. Game photo reasons: wrong_game, inappropriate, copyright, spam, low_quality. Location photo reasons: not_this_location, inappropriate, copyright, spam, low_quality. A member can report a photo once. ${writeNote}`,
    {
      photoId: z.string().min(1).max(60).describe("The photo's id, from kineticist_get_page_photos."),
      kind: z.enum(["game", "location"]),
      reason: z.enum(["wrong_game", "not_this_location", "inappropriate", "copyright", "spam", "low_quality"]),
      details: z.string().max(500).optional(),
    },
    async (args) => {
      const { photoId, ...rest } = args;
      return json(await post(`/api/v1/me/photos/${encodeURIComponent(photoId)}`, rest));
    },
  );
}
