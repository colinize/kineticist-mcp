// U7 — read tools for a signed-in member: library sections, following feed, membership, downloads.
// Plan: docs/plans/2026-11-26-2306-feat-mcp-member-sign-in-and-parity-plan.md (U7).

import { z } from "zod";
import { json, READ, type MemberToolContext, type ToolMeta } from "./context.js";

export const LIBRARY_TOOL_META: Record<string, ToolMeta> = {
  kineticist_get_my_library: { title: "Get your library", ...READ },
  kineticist_get_following_feed: { title: "Get your following feed", ...READ },
  kineticist_get_my_membership: { title: "Get your membership", ...READ },
  kineticist_get_my_downloads: { title: "Get your downloads", ...READ },
};

const LIBRARY_SECTIONS = [
  "owned",
  "previously_owned",
  "want_to_play",
  "want_to_own",
  "plays",
  "ratings",
  "reviews",
  "favorites",
  "comments",
  "photos",
] as const;

export function registerLibraryTools(ctx: MemberToolContext): void {
  const { tool, api } = ctx;
  /** `?a=1&b=2` from the arguments that were given, or nothing. */
  const qs = (params: Record<string, string | number | undefined>) => {
    const q = ctx.query(params);
    return q ? `?${q}` : "";
  };

  tool(
    "kineticist_get_my_library",
    "Read the signed-in member's own Kineticist library, one section at a time: owned (games they own now, with purchase details), previously_owned, want_to_play, want_to_own, plays (play diary), ratings (fun scores for games and Hype Index themes), reviews (written reviews) favorites (liked games, locations, Hype Index themes, and creators they follow; narrow with kind), comments (their own comments with the id the comment tools take and what each is on) or photos (their own game and location photos with the id and kind the photo tools take). Always their own rows, their private ones included. Each row carries the game's kineticist.com page url where it has one. Paged with limit (1-100, default 25) and offset; the answer's pagination block gives total and has_more, and links.next is the next page. Read-only.",
    {
      section: z.enum(LIBRARY_SECTIONS).describe("Which part of the library to read."),
      kind: z
        .enum(["game", "creator", "location", "hype_theme"])
        .optional()
        .describe("Only for section=favorites: narrow to one kind of favorite."),
      limit: z.number().int().min(1).max(100).optional().describe("Rows per page, 1-100. Default 25."),
      offset: z.number().int().min(0).optional().describe("Rows to skip. Default 0."),
    },
    async (args) => {
      const data = await api(`/api/v1/me/library${qs({ section: args.section, kind: args.kind, limit: args.limit, offset: args.offset })}`);
      return json(data);
    },
  );

  tool(
    "kineticist_get_following_feed",
    "Read the signed-in member's following feed: the newest episodes, videos and posts from the pinball creators they follow, 30 per page. Each item has its title, summary, the creator and a link to the original. Page with page (1 is newest). Read-only.",
    {
      page: z.number().int().min(1).max(10_000).optional().describe("Page number, 30 items each. Default 1."),
    },
    async (args) => {
      const data = await api(`/api/v1/me/following/feed${qs({ page: args.page })}`);
      return json(data);
    },
  );

  tool(
    "kineticist_get_my_membership",
    "Read the signed-in member's Kineticist membership, live: whether they are a member, the status (active, ending when renewal is off, payment_failing when a card was declined, comped for a free membership from Kineticist, ended, or free), the tier (Friend of Kineticist, Supporter or TWIP Premium), where it comes from, the billing interval, when the paid period ends and, when renewal is off, the date it ends. A free or ended member gets the link to join. Read-only.",
    {},
    async () => json(await api("/api/v1/me/membership")),
  );

  tool(
    "kineticist_get_my_downloads",
    "Read what the Kineticist downloads page (manuals, schematics, ROMs, parts lists) shows the signed-in member: the file catalog with the same search and filters, 24 files a page, plus the member's access (free with an account, 20 downloads an hour). The site keeps no per-member download history. For a file's link, call kineticist_get_file_download_link with the row's game slug as gameId and its id as fileId. Read-only.",
    {
      q: z.string().max(100).optional().describe("Game name search, as in the page's search box."),
      type: z.string().max(40).optional().describe("File type filter, e.g. manual, schematic, rom."),
      format: z.string().max(20).optional().describe("File format filter, e.g. pdf, zip."),
      sort: z.enum(["downloads", "recent", "name"]).optional().describe("Order. Default downloads."),
      game: z.string().max(200).optional().describe("A game's slug: only that game's files."),
      page: z.number().int().min(1).max(10_000).optional().describe("Page number. Default 1."),
    },
    async (args) => json(await api(`/api/v1/me/downloads${qs({ q: args.q, type: args.type, format: args.format, sort: args.sort, game: args.game, page: args.page })}`)),
  );
}
