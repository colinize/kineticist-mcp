import { McpServer, type ToolCallback } from "@modelcontextprotocol/server";
import { z, type ZodRawShape } from "zod";

import {
  CARD_MIME,
  CARD_URI,
  buildFilesCard,
  buildGameCard,
  buildGamesCard,
  buildHypeCard,
  buildNewsCard,
  buildPlacesCard,
  buildSearchCard,
  buildTeamCard,
  buildVenueCard,
  withoutImages,
} from "./cards.js";
import { OVERWRITES, PUBLISHES, READ, WRITE, type MemberToolContext, type ToolMeta } from "./member-tools/context.js";
import { FIND_EVENTS_OUTPUT_SCHEMA, registerEventTools } from "./event-tools.js";
import { LIBRARY_TOOL_META, registerLibraryTools } from "./member-tools/library.js";
import { LIST_TOOL_META, registerListTools } from "./member-tools/lists.js";
import { SOCIAL_TOOL_META, registerSocialTools } from "./member-tools/social.js";
import {
  looksLikeSlug,
  slugToSearchText,
  slugYear,
  rankByYear,
  pickResolvedGame,
  resolvedGameNote,
  ARG_ALIASES,
  applyArgAliases,
  nameToSlug,
  NO_CLOSE_GAME,
  otherIdKind,
  closestGamesText,
} from "./game-lookup.js";
export { slugToSearchText, slugYear, rankByYear, pickResolvedGame, resolvedGameNote, ARG_ALIASES, applyArgAliases, nameToSlug, NO_CLOSE_GAME, otherIdKind, closestGamesText } from "./game-lookup.js";

export interface CreateMCPServerOptions {
  /**
   * The caller's API key. null = anonymous (the HTTP transport's no-key path):
   * only the read-only catalog tools are registered and no Authorization
   * header is sent. Tools that change account data need a key.
   */
  apiKey: string | null;
  apiBaseUrl?: string;
  /**
   * Optional fetch replacement. The HTTP transport injects an in-process
   * dispatcher here so tool calls skip the network; the stdio bin omits it
   * and uses global fetch. Same (url, init) contract as fetch.
   */
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  /**
   * Optional best-image lookup (raw game UUID in). The HTTP transport injects
   * one backed by the private image inventory; get_game_details and
   * get_random_game then add `best_image` to the game. The stdio bin omits it
   * and its answers carry no best_image.
   */
  bestGameImage?: (gameId: string) => Promise<BestGameImage | null>;
  /**
   * Optional cards (MCP Apps). The HTTP transport passes the card page's
   * HTML; the server then serves it as a ui:// resource, the read tools that
   * have a card point at it, and their results carry the card's data in
   * `structuredContent.card` (src/cards.ts); `events` adds the events card. The written answer is unchanged.
   * The stdio bin omits it.
   */
  cards?: { html: string; csp?: { resourceDomains?: string[]; connectDomains?: string[] }; events?: import("./cards.js").EventsCardOptions };
  /**
   * Called when a tool's answer doesn't fit its declared output schema (the
   * API changed shape). The answer still goes out, moved under
   * `structuredContent.answer` so the SDK's output check passes; the HTTP
   * route reports it to Sentry. Without it the mismatch is only logged.
   */
  onOutputMismatch?: (tool: string, issues: string) => void;
  /**
   * Member sign-in (the HTTP route sets it while sign-in is on). Every tool
   * then declares `securitySchemes` in its _meta: lookups work signed out,
   * account tools need OAuth. A signed-out caller (apiKey null) also sees the
   * account tools; calling one answers with an error carrying
   * `_meta["mcp/www_authenticate"]` = `challenge`, which starts sign-in in
   * clients that read it. Omitted, nothing changes.
   */
  signIn?: { challenge: string };
  /**
   * Market data (the HTTP route sets it only for a keyed caller whose account
   * may read it). Registers `get_market_data`. Omitted, the tool does not
   * exist: nothing lists it and nothing can call it. The stdio bin omits it.
   */
  marketData?: boolean;
  /**
   * Events (the HTTP route sets it while MCP_EVENTS_ENABLED is on). Registers
   * `find_pinball_events` for every caller, keyed or not, and the
   * `plan_event_trip` prompt. Omitted, neither exists. The stdio bin sets it.
   */
  events?: boolean;
}

export interface BestGameImage {
  url: string;
  kind: string;
  width: number | null;
  height: number | null;
}

const DEFAULT_API_BASE_URL = "https://www.kineticist.com";

/** The API answered 404: the game, person or file asked for doesn't exist. */
class NotFoundError extends Error {
  /** The endpoint's `error` object, when it sent one (message without the hint, plus any extra fields). */
  readonly apiError: { message?: string; [key: string]: unknown } | null;
  constructor(message: string, apiError: NotFoundError["apiError"] = null) {
    super(message);
    this.apiError = apiError;
  }
}

// Public API returns game ids like "gm_<uuid>". /me/* endpoints expect the raw
// UUID. Strip the prefix so agents can paste the id they got from
// get_game_details without a second step.
function stripGamePrefix(id: string): string {
  return id.startsWith("gm_") ? id.slice(3) : id;
}

const GAME_ID_SCHEMA = z.string().min(1).describe(
  "Game UUID. Accepts both the raw UUID and the 'gm_'-prefixed form that get_game_details returns (prefix stripped automatically).",
);

interface GameFileItem {
  id: string;
  name: string;
  description?: string | null;
  file_type?: string | null;
  format?: string | null;
  size_bytes?: number | null;
  language?: string | null;
  machines?: {
    id: string;
    slug: string;
    name: string;
    manufacturer?: { name: string } | null;
    relationship: "edition" | "also_made_as";
  }[];
}

/** Tools registered for anonymous callers: catalog reads only, nothing under /me. */
export const ANONYMOUS_TOOL_NAMES = [
  "search_pinball_games",
  "get_game_details",
  "get_random_game",
  "get_pinball_stats",
  "get_game_credits",
  "list_game_files",
  // Read over /api/v1/{where-to-play,search,page,whats-new}, like the tools above.
  "where_to_play",
  "search",
  "get",
  "whats_new",
] as const;

/** Canonical site origin for reader-facing page links. Always production,
 *  whatever apiBaseUrl the factory was given: answers should send readers to
 *  the public site, not to a staging or localhost API host. */
const SITE_URL = "https://www.kineticist.com";

export function gamePageUrl(slug: string): string {
  return `${SITE_URL}/games/pinball/${slug}`;
}

export function locationPageUrl(slug: string): string {
  return `${SITE_URL}/locations/${slug}`;
}

export function personPageUrl(slug: string): string {
  return `${SITE_URL}/people/${slug}`;
}

/** What a reader sees about downloading, shared by list_game_files. Site
 *  downloads are sign-in gated (src/lib/actions/file-download.ts). */
export function filesDownloadNote(slug: string | null): string {
  // The URL ends the line with nothing after it: chat clients that autolink
  // would otherwise fold a trailing period into the anchor.
  const note = "Downloading a file needs a free Kineticist account: sign in on the site, then use the game page's Documentation section.";
  return slug ? `${note}\n${gamePageUrl(slug)}#documentation` : `${note} The game page is on www.kineticist.com.`;
}

/** An answer as a structuredContent object: itself when it is one, else wrapped as `answer`. */
function fieldsOf(answer: unknown): Record<string, unknown> {
  return answer && typeof answer === "object" && !Array.isArray(answer) ? (answer as Record<string, unknown>) : { answer };
}

// --- get_market_data wording ---
// Says what each number is. Never how it was worked out, never where it came
// from (CLAUDE.md, "Reader-visible changes").
export const MARKET_DATA_DESCRIPTION =
  "How a pinball machine is doing in the market: \"how many people own Godzilla?\", \"what are people asking for JAWS?\", \"which Stern games have the most owners?\". " +
  "Pass `game` for one game. Leave it out for a list, most owned first; `manufacturer` and `year` narrow it. " +
  "Each row has `owners` (estimated number of owners), `on_location` (copies on location) and `median_asking_price_usd` (median asking price in US dollars: what sellers ask, not what games sell for). " +
  "A null number is unknown, not zero. " +
  "A game can have more than one row when one of its editions is counted on its own; that row carries `edition`. " +
  "`as_of` is when the numbers were last updated; when `stale` is true they are more than two days old, so say so. " +
  "Only some games are covered. A game with none comes back with an empty `data` and a `note` saying so. " +
  "Each row's `game.url` is the game's page on kineticist.com (link it when citing).";

export const MARKET_DATA_NO_DATA = "Kineticist has no market data for this game.";

export function marketDataStaleNote(asOf: string | null): string {
  return asOf ? `This data was last updated on ${asOf.slice(0, 10)}.` : "Kineticist has no record of when this data was last updated.";
}

// --- Output schemas ---
// Declared for the four tools that carry most traffic, so clients and models
// know the answer's fields up front. The SDK rejects a successful call whose
// structuredContent doesn't match, so these name only fields the answer
// always has the type of, every field is optional and nullable, and every
// object is loose (more fields than listed are fine). They describe; they
// never constrain what the API may add.
const str = z.string().nullish();
const num = z.number().nullish();
const loose = z.looseObject;

const GAME_ROW = loose({
  slug: str,
  name: str,
  url: str.describe("The game's page on kineticist.com"),
  first_manufacture_year: num,
  newest_edition_year: num,
  in_production: z.boolean().nullish(),
  average_fun_score: num.describe("Community fun score, 0-100"),
  editions_count: num,
  manufacturer: loose({ name: str, slug: str }).nullish(),
});

export const OUTPUT_SCHEMAS = {
  search_pinball_games: loose({
    data: z.array(GAME_ROW).nullish(),
    pagination: loose({ total: num, has_more: z.boolean().nullish() }).nullish(),
    matched_by: str,
    note: str,
    suggestions: z.array(loose({ slug: str, name: str })).nullish(),
  }),
  get_game_details: loose({
    data: loose({
      slug: str,
      name: str,
      url: str,
      in_production: z.boolean().nullish(),
      manufacturer: loose({ name: str, slug: str }).nullish(),
      editions: z.array(loose({ name: str, slug: str, msrp: z.union([z.string(), z.number()]).nullish() })).nullish(),
    }).nullish(),
    note: str,
  }),
  get_game_credits: loose({
    data: z
      .array(loose({ role: str, role_name: str, is_lead: z.boolean().nullish(), person: loose({ name: str, slug: str, url: str }).nullish(), edition: loose({ name: str, slug: str }).nullish() }))
      .nullish(),
    game_url: str,
    note: str,
  }),
  where_to_play: loose({
    searched: str,
    venues: z
      .array(loose({ name: str, slug: str, url: str, city: str, state: str, distance_miles: num, machines_count: num, kinds: z.array(z.string()).nullish() }))
      .nullish(),
    game: loose({ name: str, slug: str, year: num, manufacturer: str }).nullish(),
    other_matches: z.array(loose({ name: str, slug: str, year: num })).nullish(),
    note: str,
    error: str,
  }),
} as const;

/** Output schemas for OPTIONAL_TOOL_META tools; same rules as OUTPUT_SCHEMAS. */
export const OPTIONAL_OUTPUT_SCHEMAS = {
  find_pinball_events: FIND_EVENTS_OUTPUT_SCHEMA,
  get_market_data: loose({
    as_of: str.describe("When the numbers were last updated"),
    stale: z.boolean().nullish(),
    count: num,
    total: num,
    game: loose({ slug: str, url: str }).nullish(),
    data: z
      .array(
        loose({
          name: str,
          year: num,
          manufacturer: str,
          game: loose({ slug: str, name: str, url: str }).nullish(),
          edition: loose({ slug: str, name: str }).nullish(),
          owners: num.describe("Estimated number of owners"),
          on_location: num.describe("Copies on location"),
          median_asking_price_usd: num.describe("Median asking price in US dollars. An asking price, not a sale price"),
        }),
      )
      .nullish(),
    note: str,
  }),
} as const;

// List results (2026-07-28 `ttlMs`/`cacheScope`). The tool list changes only
// on deploy, and differs between keyed and keyless callers, so clients may
// keep it an hour but shared caches may not.
export const CACHE_HINTS = {
  "tools/list": { ttlMs: 60 * 60 * 1000, cacheScope: "private" },
  "prompts/list": { ttlMs: 60 * 60 * 1000, cacheScope: "private" },
  "resources/list": { ttlMs: 60 * 60 * 1000, cacheScope: "private" },
  "resources/read": { ttlMs: 60 * 60 * 1000, cacheScope: "private" },
  "server/discover": { ttlMs: 60 * 60 * 1000, cacheScope: "private" },
} as const;

// Prompts: name, menu copy and the message each sends.
export const PROMPTS: {
  name: string;
  title: string;
  description: string;
  args?: Record<string, z.ZodString | z.ZodOptional<z.ZodString>>;
  message: (args: Record<string, string | undefined>) => string;
}[] = [
  {
    name: "plan_pinball_trip",
    title: "Plan a pinball trip",
    description: "Where to play pinball in a city you're visiting, and what's worth playing there.",
    args: { place: z.string().min(1).max(80).describe("City or postal code") },
    message: ({ place }) =>
      `I'm visiting ${place}. Using Kineticist, find the best pinball locations there: which have the most machines, and which games are worth seeking out. Link each location's Kineticist page.`,
  },
  {
    name: "compare_editions",
    title: "Compare a game's editions",
    description: "Pro, Premium and LE side by side: list price, what each adds, and whether it's still made.",
    args: { game: z.string().min(1).max(80).describe("Game name, like Godzilla") },
    message: ({ game }) =>
      `Compare the editions of ${game} using Kineticist: each edition's list price, what it adds over the others, and whether it's still in production. Link the game's Kineticist page.`,
  },
  {
    name: "this_week_in_pinball",
    title: "This week in pinball",
    description: "The week's pinball news, new videos and podcasts from creators, and Hype Index moves.",
    message: () =>
      "What's new in pinball this week? Use Kineticist's latest news, creator videos and podcasts, and Hype Index moves, and link each story.",
  },
];

/** Prompts that exist only with the factory's `events` option. */
export const EVENT_PROMPTS: typeof PROMPTS = [
  {
    name: "plan_event_trip",
    title: "Plan a trip to a pinball event",
    description: "Pinball shows and tournaments near a place, and when they run.",
    args: {
      place: z.string().min(1).max(80).describe("A city, postal code, state or country"),
      dates: z.string().max(80).optional().describe("When, like \"next spring\" or \"June 2027\""),
    },
    message: ({ place, dates }) =>
      `I'd like to go to a pinball show or tournament near ${place}${dates ? `, ${dates}` : ""}. Using Kineticist, find the events: when and where each one runs, which circuit it's part of, and how far it is. Link each event's Kineticist page.`,
  },
];


/**
 * Display title + MCP tool annotations for every tool. Clients use these to
 * group tools (Claude files read-only tools apart from ones that change
 * data) and to decide when to ask before a call. Which writes are destructive
 * or open-world: OVERWRITES and PUBLISHES in member-tools/context.ts.
 */
export const TOOL_META: Record<string, ToolMeta> = {
  search_pinball_games: { title: "Search pinball games", ...READ },
  get_game_details: { title: "Get game details", ...READ },
  where_to_play: { title: "Find where to play", ...READ },
  search: { title: "Search Kineticist", ...READ },
  get: { title: "Read a Kineticist page", ...READ },
  whats_new: { title: "What's new in pinball", ...READ },
  get_random_game: { title: "Get a random game", ...READ, idempotentHint: false },
  get_pinball_stats: { title: "Get database stats", ...READ },
  get_game_credits: { title: "Get a game's design team", ...READ },
  list_game_files: { title: "List a game's files", ...READ },
  kineticist_log_play: { title: "Log a play", ...WRITE },
  kineticist_toggle_ownership: { title: "Mark a game owned or not owned", ...WRITE },
  kineticist_toggle_want: { title: "Toggle want to play or own", ...WRITE },
  kineticist_set_fun_score: { title: "Set your fun score", ...WRITE, ...OVERWRITES, idempotentHint: true },
  kineticist_undo_last_play: { title: "Undo your last play", ...WRITE, destructiveHint: true },
  kineticist_toggle_favorite: { title: "Favorite a game or follow a creator", ...WRITE },
  kineticist_delete_fun_score: { title: "Delete your fun score", ...WRITE, destructiveHint: true, idempotentHint: true },
  kineticist_update_play_log: { title: "Edit a play", ...WRITE, ...OVERWRITES, idempotentHint: true },
  kineticist_delete_play_log: { title: "Delete a play", ...WRITE, destructiveHint: true, idempotentHint: true },
  kineticist_update_ownership_details: { title: "Edit ownership details", ...WRITE, ...OVERWRITES, idempotentHint: true },
  kineticist_submit_review: { title: "Save your review", ...WRITE, ...OVERWRITES, ...PUBLISHES, idempotentHint: true },
  kineticist_delete_review: { title: "Delete your review", ...WRITE, destructiveHint: true, idempotentHint: true },
  kineticist_get_my_state: { title: "Get your status for a game", ...READ },
  ...LIBRARY_TOOL_META,
  ...LIST_TOOL_META,
  ...SOCIAL_TOOL_META,
};

/** Tools that act on the signed-in account: every tool outside the anonymous set. */
export const ACCOUNT_TOOL_NAMES: readonly string[] = Object.keys(TOOL_META).filter(
  (name) => !(ANONYMOUS_TOOL_NAMES as readonly string[]).includes(name),
);

/**
 * Tools that exist only when the factory is given their option (today:
 * `marketData`). Kept out of TOOL_META so the signed-in tool list, and
 * everything derived from it, is unchanged while they are dark.
 */
export const OPTIONAL_TOOL_META: Record<string, ToolMeta> = {
  get_market_data: { title: "Get market data", ...READ },
  find_pinball_events: { title: "Find pinball events", ...READ },
};

type Json = Record<string, unknown>;

/** is_lead marks the first chair only where several people share a role (a
 *  handful of games), so `false` reads as "not the lead" when it means "no
 *  ranking". Answers keep it only when true. */
export function dropFalseLead(credits: unknown): void {
  if (!Array.isArray(credits)) return;
  for (const c of credits as Json[]) if (c && c.is_lead === false) delete c.is_lead;
}

/** The API's last_manufacture_year is the newest edition's year, not the
 *  year production stopped, so next to in_production: true it read as a
 *  contradiction (Godzilla in production, "last made 2024"). Answers carry it
 *  as newest_edition_year. Mutates `game`. */
export function renameEndYear(game: unknown): void {
  const g = game as Json | null;
  if (!g || !("last_manufacture_year" in g)) return;
  g.newest_edition_year = g.last_manufacture_year;
  delete g.last_manufacture_year;
}

export const YEAR_FIELDS_NOTE =
  "`newest_edition_year` is the year the newest edition came out, not the year production ended; `in_production` says whether the game is still made.";

export const COMBINED_TITLES_NOTE =
  "This game's name joins several titles built on one playfield and sold under different themes; each title is listed among its editions. Kineticist groups them this way on purpose, so describe them as one design with several themes, not as a mistake.";

export const REMAKE_EDITIONS_NOTE =
  "Some editions filed on this game belong to its remakes and are listed under each remake's `editions`, not here. This game's in_production includes those remake editions; its newest_edition_year does not.";

/**
 * Game detail data as answers show it. Editions the API marks with a
 * remake_game_id (a remake's editions filed on the original, which the game
 * page hides) move onto that remake, so the original lists only its own
 * machines. Mutates and returns `data`.
 */
export function shapeGameData(data: Json): Json {
  // The API supplies url and newest_edition_year; last_manufacture_year stays
  // there for app makers, but beside in_production it reads as "production
  // stopped", so answers leave it out.
  delete data.last_manufacture_year;
  const remakes = Array.isArray(data.remakes) ? (data.remakes as Json[]) : [];

  if (Array.isArray(data.editions)) {
    const own: Json[] = [];
    const moved: Json[] = [];
    for (const e of data.editions as Json[]) {
      const remakeId = e?.remake_game_id;
      if (typeof remakeId !== "string") {
        own.push(e);
        continue;
      }
      const home = remakes.find((rm) => rm.id === remakeId);
      if (home) {
        const list = Array.isArray(home.editions) ? (home.editions as Json[]) : [];
        list.push(e);
        home.editions = list;
      } else {
        moved.push(e);
      }
    }
    if (own.length !== data.editions.length) {
      data.editions = own;
      data.editions_count = own.length;
      if (moved.length > 0) data.remake_editions = moved;
      data.remake_editions_note = REMAKE_EDITIONS_NOTE;
    }
  }

  // "Family Guy / Shrek": Claude read the joined name as a merge error (2026-10-18).
  if (typeof data.name === "string" && data.name.includes(" / ")) data.combined_titles_note = COMBINED_TITLES_NOTE;

  dropEmptyFields(data.editions);
  dropEmptyFields(data.remake_editions);
  for (const rm of remakes) dropEmptyFields(rm.editions);

  dropFalseLead(data.credits);
  return data;
}

/**
 * Leaves out edition fields with no value. Shown as null beside a sibling
 * that has one (the 70th Anniversary Godzilla's MPU), Claude called it a data
 * gap in its answer (2026-10-18). Mutates each edition in place.
 */
function dropEmptyFields(list: unknown): void {
  if (!Array.isArray(list)) return;
  for (const e of list as Json[]) {
    if (!e || typeof e !== "object") continue;
    for (const key of Object.keys(e)) {
      if (e[key] === null || e[key] === undefined) delete e[key];
    }
  }
}

/**
 * What the client hands the model at connect time: when to reach for these
 * tools. Without it ChatGPT answered pinball questions from web search and
 * used the connector only when told to (2026-10-16).
 */
export function serverInstructions(keyed: boolean, events = false): string {
  const lines = [
    "Kineticist (kineticist.com) is a pinball publication and database. These tools cover pinball machines and their editions, list prices (MSRP) and production status; design credits; places to play near a postal code or city, and which venues have a given machine; manufacturers, designers and other people; recent pinball news and creator videos; and Kineticist's Hype Index of pinball themes.",
    "Which tool: where_to_play for places to play; whats_new for recent pinball news, new videos and podcasts from pinball creators, and Hype Index moves; search_pinball_games and get_game_details for machines, their editions, prices and production status; get_game_credits for who designed a game; list_game_files for manuals and schematics; search for anything else on the site, then get to read a result's page.",
    "Answers include kineticist.com page links (url); cite them when using Kineticist's data. News results are summaries, and the full story is at the article link.",
    "A creator video or news tag can name a homebrew, another manufacturer's game or an unreleased one, so a game named there may not have its own entry in the database.",
    "A game named with slashes, like \"Family Guy / Shrek\", is one playfield sold under several themes, grouped on purpose.",
  ];
  if (events) {
    lines.push("find_pinball_events finds pinball shows and circuit tournaments by place, dates, kind and circuit. Leagues and other local tournaments aren't on Kineticist's calendar.");
  }
  if (keyed) lines.push("Tools starting with kineticist_ act on the API key owner's own Kineticist library (plays, ownership, wishlist, fun scores, reviews).");
  return lines.join("\n\n");
}

/**
 * What a signed-out account tool answers. Apps that can't sign in (R11) get
 * the free account and the API key as the way in. Exported so the 401 body
 * says the same.
 */
export const SIGN_IN_NEEDED =
  `Sign in to Kineticist to use this. Your app will ask you to connect your Kineticist account. If it can't, make a free account at ${SITE_URL}/signup and add an API key from ${SITE_URL}/settings?tab=developer.`;

/** The write note while member sign-in is on: the caller may be a signed-in member or a key owner. */
const NOTE_WRITE_MEMBER =
  "Acts on the caller's own Kineticist account (the signed-in member, or the API key owner). Agents that make many calls per task use up a free account's daily allowance quickly.";

const NOTE_WRITE_TIER ="Acts on the API key owner's own library. Available on every tier, but agents that make many calls per task burn through a free-tier daily quota quickly. Email colin@kineticist.com for a higher ceiling.";

/**
 * Build a Kineticist MCP server bound to a specific API key. Stateless: each
 * call returns a fresh McpServer with its own API client closure. No
 * module-level mutable state, no process.env reads at construction.
 *
 * The stdio bin (src/index.ts) and the HTTP transport route handler
 * (src/app/api/mcp/route.ts) both call this factory.
 */
export function createKineticistMCPServer(
  options: CreateMCPServerOptions,
): McpServer {
  const { apiKey, apiBaseUrl = DEFAULT_API_BASE_URL, fetchImpl, bestGameImage, cards, onOutputMismatch, signIn, marketData, events } = options;
  const anonymous = new Set<string>(ANONYMOUS_TOOL_NAMES);
  if (events) anonymous.add("find_pinball_events");
  // Sign-in off keeps today's wording exactly (KTD11).
  const writeNote = signIn ? NOTE_WRITE_MEMBER : NOTE_WRITE_TIER;

  /**
   * Shape a game resource ({ id: "gm_…", data }) for an assistant: page links,
   * remake editions moved onto their remake, no false is_lead flags, and
   * `best_image` when a lookup was injected.
   */
  async function shapeGameAnswer(resource: unknown): Promise<unknown> {
    const r = resource as { id?: unknown; data?: Record<string, unknown> } | null;
    if (!r?.data) return resource;
    shapeGameData(r.data);
    if (bestGameImage && typeof r.id === "string") {
      r.data.best_image = await bestGameImage(stripGamePrefix(r.id));
    }
    return resource;
  }

  async function api(path: string, init?: RequestInit): Promise<unknown> {
    const url = `${apiBaseUrl}${path}`;
    const headers = {
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(init?.headers as Record<string, string> | undefined),
    };
    const res = await (fetchImpl ?? fetch)(url, { ...init, headers });

    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: { message?: string; hint?: string; [key: string]: unknown };
      } | null;
      const msg = body?.error?.message ?? `API error ${res.status}`;
      const hint = body?.error?.hint ?? "";
      const text = `${msg}${hint ? ` (${hint})` : ""}`;
      throw res.status === 404 ? new NotFoundError(text, body?.error ?? null) : new Error(text);
    }

    return res.json();
  }

  /**
   * Read one game by id. When the id doesn't resolve and looks like a guessed
   * slug, the 404 comes back with the closest games appended, so the agent
   * can retry with a real slug instead of giving up. The API's own message
   * stays first: mcp-analytics recognises a not-found answer by its hint.
   *
   * When exactly one game has the guessed name (pickResolvedGame), it reads
   * that game instead and returns its slug as `resolved`, so the tool can say
   * which game it answered for. Prod 2026-11-23: a Claude.ai agent asked for
   * "venom", got "Closest games: venom-2023", and gave up rather than retry.
   */
  async function readGame<T>(id: string, read: (id: string) => Promise<T>): Promise<{ value: T; resolved: string | null }> {
    try {
      return { value: await read(id), resolved: null };
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err;
      const wrongKind = otherIdKind(id);
      if (wrongKind) throw new NotFoundError(`${err.message} ${wrongKind}`, err.apiError);
      // A name sent as the id ("Medieval Madness") is matched like a guessed
      // slug, so it resolves only when exactly one game has that name.
      const guess = nameToSlug(id);
      const candidates = await gameCandidates(guess, id);
      const q = slugToSearchText(guess);
      const pick = q ? pickResolvedGame(candidates, q, slugYear(guess)) : null;
      if (pick) {
        try {
          return { value: await read(pick.slug), resolved: pick.slug };
        } catch (retryErr) {
          // A pick that won't read either falls back to the suggestions below.
          if (!(retryErr instanceof NotFoundError)) throw retryErr;
        }
      }
      const matches = candidates.slice(0, 3);
      // Nothing close (a bare number, a word no game has): still say what to do next.
      if (matches.length === 0) throw new NotFoundError(`${err.message} ${NO_CLOSE_GAME}`, err.apiError);
      throw new NotFoundError(`${err.message} ${closestGamesText(matches)}`, err.apiError);
    }
  }

  /** Search hits for a guessed slug, the asked-for year first, leaving out the id already read; [] when the id isn't a guess. */
  async function gameCandidates(id: string, read: string = id) {
    const q = slugToSearchText(id);
    if (!q) return [];
    let body: { data?: { slug?: unknown; name?: unknown; first_manufacture_year?: unknown; manufacturer?: { name?: unknown } | null }[] };
    try {
      // Five, so a game from the asked-for year can rise into the three shown.
      body = (await api(`/api/v1/games?q=${encodeURIComponent(q)}&limit=5`)) as typeof body;
    } catch {
      // no-silent-failure: best-effort suggestions; the caller rethrows the original not-found.
      return [];
    }
    const matches = (Array.isArray(body?.data) ? body.data : [])
      .filter((g): g is typeof g & { slug: string } => typeof g.slug === "string" && g.slug !== read)
      .map((g) => ({
        slug: g.slug,
        name: typeof g.name === "string" ? g.name : undefined,
        year: typeof g.first_manufacture_year === "number" ? g.first_manufacture_year : null,
        manufacturer: typeof g.manufacturer?.name === "string" ? g.manufacturer.name : null,
      }));
    return rankByYear(matches, slugYear(id));
  }

  async function postAction(body: Record<string, unknown>): Promise<unknown> {
    const res = (await api("/api/v1/me/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })) as { success?: boolean; error?: string };
    if (res && res.success === false) {
      throw new Error(res.error ?? "Action failed");
    }
    return res;
  }

  const server = new McpServer(
    {
      name: "kineticist",
      title: "Kineticist",
      version: "1.8.0",
      description: "Pinball machines, places to play, designers, news and the Hype Index from Kineticist.",
      websiteUrl: SITE_URL,
    },
    { instructions: serverInstructions(apiKey !== null, events), cacheHints: CACHE_HINTS },
  );

  // Every tool goes through here so none ships without a title and
  // annotations (TOOL_META throws on a name it doesn't know).
  function tool<Shape extends ZodRawShape>(
    name: string,
    description: string,
    inputSchema: Shape,
    cb: ToolCallback<z.ZodObject<Shape>>,
    _meta?: Record<string, unknown>,
  ) {
    const outputSchema = ({ ...OUTPUT_SCHEMAS, ...OPTIONAL_OUTPUT_SCHEMAS } as Record<string, z.ZodType | undefined>)[name];
    const meta = TOOL_META[name] ?? OPTIONAL_TOOL_META[name];
    if (!meta) throw new Error(`No TOOL_META entry for MCP tool "${name}"`);
    const { title, ...hints } = meta;
    const isAccountTool = !anonymous.has(name);
    if (signIn) {
      _meta = {
        ..._meta,
        securitySchemes: isAccountTool ? [{ type: "oauth2" }] : [{ type: "noauth" }, { type: "oauth2" }],
      };
    }
    if (signIn && isAccountTool && apiKey === null) {
      const challenge = signIn.challenge;
      cb = (async () => ({
        isError: true,
        content: [{ type: "text" as const, text: SIGN_IN_NEEDED }],
        _meta: { "mcp/www_authenticate": [challenge] },
      })) as unknown as ToolCallback<z.ZodObject<Shape>>;
    }
    // A slug or id that doesn't exist is an ordinary answer, not a failure:
    // hand it back as a tool error so it isn't reported as an exception.
    const handler = (async (args, ctx) => {
      try {
        const result = await cb(args, ctx);
        return outputSchema ? fitOutput(name, outputSchema, result) : result;
      } catch (err) {
        if (err instanceof NotFoundError) {
          return { isError: true, content: [{ type: "text" as const, text: err.message }] };
        }
        throw err;
      }
    }) as ToolCallback<z.ZodObject<Shape>>;
    // Aliases map before the schema checks; z.preprocess publishes the same
    // JSON Schema as the plain object, so what agents see doesn't change.
    const aliases = ARG_ALIASES[name];
    const known = Object.keys(inputSchema);
    const schema = aliases
      ? (z.preprocess((raw) => applyArgAliases(raw, aliases, known), z.object(inputSchema)) as unknown as z.ZodObject<Shape>)
      : z.object(inputSchema);
    return server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: schema,
        ...(outputSchema ? { outputSchema } : {}),
        annotations: { title, ...hints },
        ...(_meta ? { _meta } : {}),
      },
      handler,
    );
  }

  /**
   * Keep a schema'd tool answering when the API's answer no longer fits the
   * schema: the SDK would otherwise turn the whole call into an error. The
   * answer moves under `answer` (a field no schema names, so it always
   * passes) and the mismatch is reported, never swallowed.
   */
  function fitOutput<R>(tool: string, schema: z.ZodType, result: R): R {
    const r = result as { isError?: boolean; structuredContent?: unknown; content?: { type: string; text?: string }[] };
    if (!r || r.isError) return result;
    const parsed = r.structuredContent === undefined ? null : schema.safeParse(r.structuredContent);
    if (parsed?.success) return result;
    const issues = parsed ? parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") : "no structuredContent";
    if (onOutputMismatch) onOutputMismatch(tool, issues);
    else console.warn(`[kineticist-mcp] ${tool} answer doesn't fit its output schema: ${issues}`);
    const answer = r.structuredContent ?? r.content?.find((c) => c.type === "text")?.text ?? null;
    return { ...r, structuredContent: { answer } } as R;
  }

  // --- prompts ---
  // Starting points that show up as slash commands in Claude. Each is one
  // user message that names the Kineticist tools' job; the assistant picks the
  // tools. Copy reviewed with colin-editor and cw-ai-check (2026-11-26).
  for (const p of events ? [...PROMPTS, ...EVENT_PROMPTS] : PROMPTS) {
    const reply = (args: Record<string, string | undefined>) => ({
      messages: [{ role: "user" as const, content: { type: "text" as const, text: p.message(args) } }],
    });
    if (p.args) server.registerPrompt(p.name, { title: p.title, description: p.description, argsSchema: z.object(p.args) }, (args) => reply(args));
    else server.registerPrompt(p.name, { title: p.title, description: p.description }, () => reply({}));
  }

  // --- cards (MCP Apps), hosted server only ---
  const cardMeta = cards ? { ui: { resourceUri: CARD_URI }, "openai/outputTemplate": CARD_URI } : undefined;
  if (cards) {
    server.registerResource(
      "kineticist-card",
      CARD_URI,
      {
        title: "Kineticist card",
        description: "Pinball machines, places to play, the week's news and design teams, drawn from Kineticist's answers.",
        mimeType: CARD_MIME,
      },
      async () => ({
        contents: [
          {
            uri: CARD_URI,
            mimeType: CARD_MIME,
            text: cards.html,
            _meta: { ui: { csp: cards.csp ?? {}, prefersBorder: false } },
          },
        ],
      }),
    );
  }

  /** structuredContent for a card result: the full answer's fields plus `card` (last, so it can't be shadowed). */
  function cardContent(answer: unknown, card: unknown): Record<string, unknown> {
    return { ...fieldsOf(answer), card };
  }

  /**
   * An answer as text, plus a card's data when cards are on and there's one to
   * draw. `structured`: the tool declares an output schema, so the answer goes
   * in structuredContent even with no card (the SDK fails a call without it).
   */
  function withCard(answer: unknown, card: () => unknown, structured = false) {
    const text = { content: [{ type: "text" as const, text: JSON.stringify(answer, null, 2) }] };
    const data = cards ? card() : null;
    // Clients that draw cards (Claude, ChatGPT) show the model only
    // structuredContent, so it carries the whole answer beside the card.
    if (data) return { ...text, structuredContent: cardContent(answer, data) };
    return structured ? { ...text, structuredContent: fieldsOf(answer) } : text;
  }

  /** A game answer as text, plus the game card. */
  function gameResult(answer: unknown, card: unknown, structured = false) {
    const data = (card as { data?: Record<string, unknown> } | null)?.data;
    return withCard(answer, () => (data ? buildGameCard(data) : null), structured);
  }

  // --- search_pinball_games ---
  tool(
    "search_pinball_games",
    "Find pinball machines: \"what Stern machines are in production right now?\", \"what pinball games has Stern made?\", \"pinball games from 1992\". `in_production` filters to machines Kineticist lists as currently made. Searches and filters the Kineticist pinball game database. Supports text search, manufacturer filtering, year ranges, production status, and sorting. Returns game names, slugs, manufacturers, fun scores, edition counts, and each game's page URL on kineticist.com (link it when citing a game). " + YEAR_FIELDS_NOTE,
    {
      q: z.string().optional().describe("Part of the game's name (2+ chars), e.g. 'godzilla' or 'black knight'. When no name contains it, Kineticist search picks the closest games and `matched_by` and `note` say so; when nothing fits, `suggestions` names the closest games."),
      manufacturer: z.string().optional().describe("Filter by manufacturer name or slug (fuzzy match — 'stern' works)"),
      in_production: z.boolean().optional().describe("Filter to only games currently in production (true) or out of production (false)"),
      year_from: z.number().optional().describe("Minimum manufacture year"),
      year_to: z.number().optional().describe("Maximum manufacture year"),
      sort: z.string().optional().describe("Sort field. Prefix with - for descending. Options: name, first_manufacture_year (games from the same year are ordered by their earliest edition date, so -first_manufacture_year puts the newest release first), average_fun_score, ratings_count. Missing values sort last; average_fun_score puts games under 5 ratings last."),
      limit: z.number().optional().describe("Results per page (1-100, default 25)"),
    },
    async (args) => {
      const params = new URLSearchParams();
      if (args.q) params.set("q", args.q);
      if (args.manufacturer) params.set("manufacturer", args.manufacturer);
      if (args.in_production !== undefined) params.set("in_production", String(args.in_production));
      if (args.year_from) params.set("year_from", String(args.year_from));
      if (args.year_to) params.set("year_to", String(args.year_to));
      if (args.sort) params.set("sort", args.sort);
      if (args.limit) params.set("limit", String(args.limit));

      const qs = params.toString();
      const data = (await api(`/api/v1/games${qs ? `?${qs}` : ""}`)) as {
        data?: { slug?: string }[];
      };
      for (const g of Array.isArray(data.data) ? data.data : []) {
        if (g.slug) Object.assign(g, { url: gamePageUrl(g.slug) });
        renameEndYear(g);
      }
      return withCard(data, () => buildGamesCard(data as Json, args), true);
    },
    cardMeta,
  );

  // --- get_game_details ---
  tool(
    "get_game_details",
    "Price, production status and details of a pinball machine: \"how much is the Godzilla Premium, and is it still made?\", \"how much is the Jurassic Park Premium?\", \"what is Godzilla pinball?\". Includes each edition's list price (MSRP) and whether the machine is in production. Full details for one game including editions (Pro/Premium/LE with pricing), images, tags, description, and rules links. `url` is the game's page on kineticist.com (link it when citing); remakes carry their own `url`. Editions that belong to a remake are listed under that remake. `best_image` (when present) is the one picture to show for the game: its URL, what it shows (backglass, photo, cabinet, flyer or playfield) and its size. Accepts slug (godzilla-2021), OPDB group ID (weeP), or OPDB machine ID (GweeP-MW95j). Use ?include=credits to also get the design team. " + YEAR_FIELDS_NOTE,
    {
      id: z.string().describe("Game slug, OPDB ID, or Kineticist game ID"),
      include_credits: z.boolean().optional().describe("Include design team credits (designer, artist, programmer, etc.)"),
    },
    async (args) => {
      // The card always shows the lead credits, so fetch them when it's on;
      // the written answer carries them only when they were asked for.
      const include = args.include_credits || cards ? "?include=credits" : "";
      const { value: raw, resolved } = await readGame(args.id, (id) => api(`/api/v1/games/${encodeURIComponent(id)}${include}`));
      const data = (await shapeGameAnswer(raw)) as {
        data?: Record<string, unknown>;
        note?: string;
      } | null;
      if (resolved && data) data.note = resolvedGameNote(args.id, resolved);
      if (!args.include_credits && data?.data && "credits" in data.data) {
        const { credits: _credits, ...rest } = data.data;
        return gameResult({ ...data, data: rest }, data, true);
      }
      return gameResult(data, data, true);
    },
    cardMeta,
  );

  // --- get_random_game ---
  tool(
    "get_random_game",
    "Suggest a pinball machine: \"surprise me\", \"pinball game of the day\". A random pinball game with full details, including `best_image` (the one picture to show) when there is one. Different game every time.",
    {},
    async () => {
      const data = await shapeGameAnswer(await api("/api/v1/games/random"));
      return gameResult(data, data);
    },
    cardMeta,
  );

  // --- get_pinball_stats ---
  tool(
    "get_pinball_stats",
    "How big is the pinball world: \"how many pinball machines are in production?\", \"how many pinball manufacturers are there?\". Kineticist database statistics: total games, games in production, total manufacturers, total designers, average fun score, most rated game, and newest game.",
    {},
    async () => {
      const data = await api("/api/v1/stats");
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- get_game_credits ---
  tool(
    "get_game_credits",
    "Who designed a pinball machine: \"who designed Medieval Madness?\", \"who designed Attack from Mars?\", \"who did the art for Twilight Zone?\". Returns the full credited team, not just the lead designer. The design team for a pinball game — designer, artist, programmer, mechanical engineer, sound designer, animator, etc. Each credit includes the person's name and role. Every row carries `role` (slug, e.g. \"design\"), `role_name` (display name, e.g. \"Design\"), and, only where several people share a role on the game, `is_lead: true` on the first chair (no is_lead means no ranking, not \"not the lead\"). Read `role_name` for human display; `role` is the stable slug for filtering. A row with an `edition` (name, slug) credits that person for that edition of the game only, such as the artist of a licensed foreign copy; rows without one cover the whole game. Each person carries `url`, their page on kineticist.com, and `game_url` is the game's page (link them when citing).",
    {
      id: z.string().describe("Game slug or ID"),
    },
    async (args) => {
      const { value, resolved } = await readGame(args.id, (id) => api(`/api/v1/games/${encodeURIComponent(id)}/credits`));
      const data = value as {
        data?: { person?: { slug?: string } }[];
        links?: { game?: string };
        game_url?: string;
        note?: string;
      };
      if (resolved) data.note = resolvedGameNote(args.id, resolved);
      for (const c of Array.isArray(data.data) ? data.data : []) {
        if (c.person?.slug) Object.assign(c.person, { url: personPageUrl(c.person.slug) });
      }
      dropFalseLead(data.data);
      const gameSlug = data.links?.game?.split("/").pop();
      if (gameSlug) data.game_url = gamePageUrl(gameSlug);
      // The team card names the game, its manufacturer and year, which the
      // credits answer doesn't carry; a failed lookup just leaves them off.
      let game: Json | null = null;
      if (cards && gameSlug) {
        const g = (await api(`/api/v1/games/${encodeURIComponent(gameSlug)}`).catch(() => null)) as { data?: Json } | null;
        game = g?.data ? { ...g.data, url: gamePageUrl(gameSlug) } : null;
      }
      return withCard(data, () => buildTeamCard(data as Json, game), true);
    },
    cardMeta,
  );

  // --- list_game_files ---
  tool(
    "list_game_files",
    "Find a pinball manual or schematic: \"where's the Firepower manual?\", \"schematics for Fish Tales\". Lists a pinball game's downloadable files (manuals, ROMs, schematics, parts lists, bulletins) grouped by the machine each file is for. Each file line ends with a one-line description of what sets it apart (edition, print, language, format) when the title alone doesn't say. Use it to answer 'which file is for which machine' — e.g. Firepower's page also carries Taito's Fire Action files, and this tool tells them apart. Pass `machine` (trm_ id, slug, UUID or OPDB machine id) to narrow to one machine. Lists metadata only and ends with the game page's Documentation link; downloading a file needs a free Kineticist account on that page.",
    {
      id: z.string().describe("Game slug or ID"),
      machine: z.string().min(1).optional().describe("Optional machine filter: trm_ id, slug, UUID or OPDB machine id"),
    },
    async (args) => {
      const qs = `limit=100${args.machine ? `&machine=${encodeURIComponent(args.machine)}` : ""}`;
      let slug = encodeURIComponent(args.id);
      let gameId = args.id;
      let resolvedNote: string | null = null;
      let body: {
        data?: GameFileItem[];
        pagination?: { total?: number; has_more?: boolean };
      };
      try {
        const read = await readGame(args.id, (id) => api(`/api/v1/games/${encodeURIComponent(id)}/files?${qs}`));
        body = read.value as typeof body;
        if (read.resolved) {
          gameId = read.resolved;
          slug = encodeURIComponent(read.resolved);
          resolvedNote = resolvedGameNote(args.id, read.resolved);
        }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
        };
      }
      const files = body.data ?? [];
      const groups = new Map<string, string[]>();
      const add = (label: string, line: string) => {
        const lines = groups.get(label) ?? [];
        lines.push(line);
        groups.set(label, lines);
      };
      for (const f of files) {
        const parts = [f.file_type, f.format, f.language, typeof f.size_bytes === "number" ? `${f.size_bytes} bytes` : null]
          .filter(Boolean)
          .join(", ");
        const line = `- ${f.name} [${f.id}] (${parts})${f.description ? `: ${f.description}` : ""}`;
        if (!f.machines || f.machines.length === 0) {
          add("Unattributed", line);
          continue;
        }
        for (const m of f.machines) {
          const maker = m.relationship === "also_made_as" && m.manufacturer?.name ? ` (${m.manufacturer.name})` : "";
          add(`${m.name}${maker} [${m.slug}]`, line);
        }
      }
      const out: string[] = resolvedNote ? [resolvedNote] : [];
      if (files.length === 0) out.push("No files found.");
      for (const [label, lines] of groups) out.push(`${label}\n${lines.join("\n")}`);
      if (body.pagination?.has_more) {
        out.push(`Showing ${files.length} of ${body.pagination.total ?? "more"} files.`);
      }
      out.push(filesDownloadNote(looksLikeSlug(gameId) ? gameId : null));
      // Keyed callers (stdio bin, API-key connectors) can still fetch a
      // signed URL themselves; an anonymous caller has no key to do it with.
      if (apiKey) {
        out.push(`With your API key: GET /api/v1/games/${slug}/files/{fileId} returns a signed download URL (rate-limited).`);
      }
      const text = { content: [{ type: "text" as const, text: out.join("\n\n") }] };
      if (!cards || files.length === 0) return text;
      // The card names the game; a failed lookup just leaves the name off.
      const g = (await api(`/api/v1/games/${slug}`).catch(() => null)) as { data?: Json } | null;
      const gameSlug = typeof g?.data?.slug === "string" ? g.data.slug : looksLikeSlug(args.id) ? args.id : null;
      const card = buildFilesCard(body as Json, g?.data ?? null, gameSlug ? gamePageUrl(gameSlug) : null);
      return card ? { ...text, structuredContent: cardContent({ ...(body as Json), summary: out.join("\n\n") }, card) } : text;
    },
    cardMeta,
  );

  // --- where_to_play, search, get, whats_new: read over /api/v1/{where-to-play,search,page,whats-new} ---
  const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });

  /** A query string from the arguments that were given. */
  function query(params: Record<string, string | number | undefined>): string {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
    return qs.toString();
  }

  /** The `data` of an endpoint's `{ object, data }` answer. */
  const dataOf = (answer: unknown): Json => (answer as { data: Json }).data;

  tool(
    "where_to_play",
    "Where to play pinball, or a specific machine: \"where can I play Godzilla near 97214?\", \"where can I play pinball in Chicago?\", \"pinball bars in Portland\". Finds pinball venues near a place: a postal code (\"60601\", \"SW1A 1AA\" with country gb) or a city (\"Chicago\", \"Portland, OR\"). Pass `game` (name or slug) to find venues that have that machine. Returns up to 10 venues, nearest first, with city, distance in miles, machine count, venue kind (bar, arcade…) and `url`, the venue's page on kineticist.com (link it; it has the address and full machine list). `searched` says which place distances are measured from (\"central Chicago, IL\" is the city centre; \"(middle of our venues there)\" means a smaller city placed by its venues); `note` says when these are the nearest anywhere rather than nearby, or when no game has exactly the name asked. A game name that fits several machines answers for the best match (`game`, with its year) and lists the rest in `other_matches`; pass one's slug as `game` to ask about that one. Machine lists come from Pinball Map and can lag.",
    {
      place: z.string().min(1).max(80).describe("Postal code or city, e.g. \"60601\", \"Chicago\", \"Portland, OR\""),
      country: z.string().length(2).optional().describe("Two-letter country code for postal codes outside the US (gb, ca, de…). Default us."),
      game: z.string().min(1).max(80).optional().describe("Only venues that have this game: a name (\"Godzilla\") or slug (godzilla-2021). A slug pins one machine."),
    },
    async (args) => {
      // Each venue already carries its `url`. A place or game that can't be
      // found is a 404 carrying the place searched; it stays a normal answer
      // ({ searched, venues: [], error }), as it was before the endpoint.
      let data: Json;
      try {
        data = dataOf(await api(`/api/v1/where-to-play?${query({ place: args.place, country: args.country, game: args.game })}`));
      } catch (err) {
        if (!(err instanceof NotFoundError) || !err.apiError) throw err;
        data = { searched: err.apiError.searched ?? "", venues: [], error: err.apiError.message };
      }
      return withCard(data, () => buildPlacesCard(data), true);
    },
    cardMeta,
  );

  tool(
    "search",
    "Look up anything pinball on Kineticist: \"who is Steve Ritchie?\", \"tell me about Spooky Pinball\", \"Kineticist articles about Pinburgh\". Searches everything on Kineticist: games, news articles, places to play, manufacturers, people, mods, Hype Index entries, creators and pinball events. Returns up to 10 matches, best first, each with its type, title, a short subtitle and `url` (its page on kineticist.com). Pass `type` to look in one kind only. For game details use get_game_details; for any other result, pass its url to `get`.",
    {
      query: z.string().min(2).max(120).describe("What to look for, e.g. \"Steve Ritchie\", \"Stern\", \"Pinburgh\""),
      type: z.enum(["game", "article", "location", "manufacturer", "person", "mod", "hype", "promoter", "event"]).optional().describe("Only this kind of result"),
    },
    async (args) => {
      // A query that trims below 2 characters was always an empty answer, not
      // an error; the endpoint would 400 it.
      const q = args.query.trim();
      if (q.length < 2) {
        const empty = { query: q, results: [] };
        return withCard(empty, () => buildSearchCard(empty));
      }
      // The REST answer's `id` and `slug` stay out of the written answer.
      const raw = dataOf(await api(`/api/v1/search?${query({ q: args.query, type: args.type })}`));
      const data = Array.isArray(raw.results)
        ? { ...raw, results: (raw.results as Json[]).map(({ id: _id, slug: _slug, ...hit }) => hit) }
        : raw;
      return withCard(data, () => buildSearchCard(data));
    },
    cardMeta,
  );

  tool(
    "get",
    "Read what Kineticist says about something: \"what does Kineticist say about Logan Arcade?\", or any www.kineticist.com link. Reads a Kineticist page by its link, as markdown: a game, Hype Index entry, place to play, manufacturer, person, mod, creator or pinball event. News articles come back as headline, date, summary and link only; the full article is at the link. Use the `url` from search or another tool.",
    {
      url: z.string().min(1).max(300).describe("A www.kineticist.com page link, e.g. https://www.kineticist.com/people/steve-ritchie"),
    },
    async (args) => {
      let data: { markdown?: string; error?: string; url?: string; card?: Json; members_section?: boolean };
      try {
        data = dataOf(await api(`/api/v1/page?${query({ url: args.url })}`)) as typeof data;
      } catch (err) {
        // Not a Kineticist link, no such article, nothing at the link, a page
        // kind not served: a 404 carrying the link read. Still a normal answer.
        if (!(err instanceof NotFoundError) || !err.apiError) throw err;
        data = { url: typeof err.apiError.url === "string" ? err.apiError.url : args.url, error: err.apiError.message };
      }
      if (data.markdown) {
        // News answers already end with the article link; don't repeat it.
        const text = data.url && !data.markdown.includes(data.url) ? `${data.markdown}\n\nPage: ${data.url}` : data.markdown;
        const answer = { content: [{ type: "text" as const, text }] };
        // Places and Hype Index themes get a card; the card data never
        // reaches the written answer.
        const card = cards && data.card ? (data.card.kind === "venue" ? buildVenueCard(data.card) : data.card.kind === "hype" ? buildHypeCard(data.card) : null) : null;
        return card ? { ...answer, structuredContent: cardContent({ markdown: text, url: data.url }, card) } : answer;
      }
      const { card: _card, members_section: _members, ...rest } = data;
      return json(rest);
    },
    cardMeta,
  );

  tool(
    "whats_new",
    "What's new in pinball: \"what's new in pinball this week?\", \"latest pinball news\", \"what's climbing the Hype Index?\". The latest Kineticist news articles (headline, date, summary and link; `members_section` means part of the article is for members; `games` lists the machines an article covers, get_game_details with a game's slug returns its editions, prices and design team; a release announced in the last few days may not have its new editions in the database yet, so check the edition dates against the article before quoting prices), new videos, podcasts and posts from the pinball creators Kineticist follows (`from_creators`: title, creator, format, date, summary, link), and Kineticist's Hype Index ranking (the current top 10 and this week's biggest climbers; `change_this_week` and `up` are places moved on the index since a week ago, positive is up, and a missing change means there's no rank from a week ago). This covers the week in pinball; each article and creator item carries its link.",
    {
      days: z.number().int().min(1).max(30).optional().describe("How far back to look for news, in days (default 7)"),
      creators: z.number().int().min(1).max(40).optional().describe("How many creator items to list (default 8). Ask for more, up to 40, for a full roundup of the window"),
    },
    async (args) => {
      // Pictures (news and creator thumbnails) are for the card; the
      // written answer leaves them out.
      const data = dataOf(await api(`/api/v1/whats-new?${query({ days: args.days, creators: args.creators })}`));
      return withCard(withoutImages(data), () => buildNewsCard(data));
    },
    cardMeta,
  );

  // --- find_pinball_events (event-tools.ts) ---
  // Dark: only while the HTTP route's events option is on. A catalog read, so
  // anonymous callers get it too.
  if (events) registerEventTools({ tool, api, query, card: cards?.events ? { options: cards.events, withCard, meta: cardMeta } : undefined });

  // Anonymous callers get the catalog reads above and nothing else, unless
  // member sign-in is on: then they see the account tools too, which answer
  // with a sign-in prompt until the member signs in.
  if (apiKey === null && !signIn) return server;

  // -------------------------------------------------------------------------
  // Write tools — act on the API key owner's own library (plays, ownership,
  // wishlist, fun score). Available on every tier; heavy agent traffic burns
  // through a free-tier daily quota quickly.
  // -------------------------------------------------------------------------

  // --- kineticist_log_play ---
  tool(
    "kineticist_log_play",
    `Log a play of a pinball game for the authenticated user. Use get_game_details first if you only have a slug — this tool needs the id from that response. playedAt must be today or earlier; at most 20 plays per game per day are accepted. Set dateKnown=false when the user has played the game but doesn't remember when or where; the diary will render "at some point". Returns playLogId, which kineticist_update_play_log and kineticist_delete_play_log take to change or remove this play. ${writeNote}`,
    {
      gameId: GAME_ID_SCHEMA,
      playedAt: z.string().describe("Play date, YYYY-MM-DD. Must be today or earlier. Still required when dateKnown is false — send today's date as a placeholder."),
      dateKnown: z.boolean().optional().describe("Defaults to true. Set to false when the play is a vague 'I played this at some point' claim with no real date."),
      locationId: z.string().uuid().optional().describe("Optional location UUID if known"),
      locationText: z.string().max(200).optional().describe("Freeform location name if locationId is unknown"),
      note: z.string().max(500).optional(),
      score: z.number().int().min(0).optional().describe("Score on the machine, not a fun rating"),
      isReplay: z.boolean().optional().describe("Flag as a replay rather than first-time play"),
    },
    async (args) => {
      const data = await postAction({ handler: "logPlay", ...args, gameId: stripGamePrefix(args.gameId) });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- kineticist_toggle_ownership ---
  tool(
    "kineticist_toggle_ownership",
    `Mark a game as owned ("own") or no longer owned ("disown") for the authenticated user. The website treats this as toggle-like — calling "own" twice will error on the second call because the first ownership record is still open. ${writeNote}`,
    {
      gameId: GAME_ID_SCHEMA,
      action: z.enum(["own", "disown"]),
      removalReason: z.enum(["sold", "traded", "other"]).optional().describe("Only meaningful when action is 'disown'"),
      removedAt: z.string().optional().describe("ISO date, YYYY-MM-DD. Only meaningful when action is 'disown'. Must be today or earlier."),
    },
    async (args) => {
      const data = await postAction({ handler: "toggleOwnership", ...args, gameId: stripGamePrefix(args.gameId) });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- kineticist_toggle_want ---
  tool(
    "kineticist_toggle_want",
    `Toggle the authenticated user's want-to-play or want-to-own flag for a game. Calling twice turns the flag back off. Logging a play or marking the game owned will auto-clear the matching want flag server-side. ${writeNote}`,
    {
      gameId: GAME_ID_SCHEMA,
      wantType: z.enum(["play", "own"]).describe("'play' toggles the want-to-play list; 'own' toggles the wishlist"),
    },
    async (args) => {
      const data = await postAction({ handler: "toggleWant", ...args, gameId: stripGamePrefix(args.gameId) });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- kineticist_set_fun_score ---
  tool(
    "kineticist_set_fun_score",
    `Set the authenticated user's fun score (1-100) for a game. Upserts — calling again overwrites. Also updates the score attached to any existing written review. ${writeNote}`,
    {
      gameId: GAME_ID_SCHEMA,
      score: z.number().int().min(1).max(100),
    },
    async (args) => {
      const data = await postAction({ handler: "updateFunScore", ...args, gameId: stripGamePrefix(args.gameId) });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- kineticist_undo_last_play ---
  tool(
    "kineticist_undo_last_play",
    `Delete the authenticated user's most recent play log for a game. Walks played_at then created_at descending. Errors if there is no play to undo. ${writeNote}`,
    {
      gameId: GAME_ID_SCHEMA,
    },
    async (args) => {
      const data = await postAction({ handler: "undoLastPlay", gameId: stripGamePrefix(args.gameId) });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- kineticist_toggle_favorite ---
  tool(
    "kineticist_toggle_favorite",
    `Toggle the authenticated user's favorite/follow. Provide gameId to favorite a game, or promoterId or promoterSlug to follow a creator (the same Following list the /promoters Following tab reads). promoterSlug is the last part of a creator's page url (https://www.kineticist.com/promoters/{slug}). Calling twice removes it. Returns { success, favorited }. ${writeNote}`,
    {
      gameId: GAME_ID_SCHEMA.optional(),
      promoterId: z
        .string()
        .uuid()
        .optional()
        .describe("Kineticist promoter (creator) UUID to follow/unfollow. Provide one of gameId, promoterId or promoterSlug."),
      promoterSlug: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("Creator slug, the last part of its page url. Used when you have the creator's page but not its UUID."),
    },
    async (args) => {
      if (!args.gameId && !args.promoterId && !args.promoterSlug) {
        throw new Error("Provide gameId (to favorite a game), or promoterId or promoterSlug (to follow a creator).");
      }
      let promoterId = args.promoterId;
      if (!promoterId && args.promoterSlug) {
        // Same lookup as the CLI's `pinball follow`: search creators, take the exact slug.
        const slug = args.promoterSlug.trim();
        const raw = dataOf(await api(`/api/v1/search?${query({ q: slug, type: "promoter" })}`));
        const hits = Array.isArray(raw.results) ? (raw.results as { id?: unknown; slug?: unknown }[]) : [];
        const hit = hits.find((r) => r.slug === slug && typeof r.id === "string");
        if (!hit) throw new NotFoundError(`No creator with the slug "${slug}".`);
        promoterId = hit.id as string;
      }
      const body = promoterId
        ? { handler: "toggleFavorite", entityType: "promoter", entityId: promoterId }
        : { handler: "toggleFavorite", gameId: stripGamePrefix(args.gameId as string) };
      const data = await postAction(body);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- kineticist_delete_fun_score ---
  tool(
    "kineticist_delete_fun_score",
    `Delete the authenticated user's fun score for a game. Errors if no score exists. The fun score recorded inside a written review is NOT removed by this — call kineticist_delete_review for that. ${writeNote}`,
    {
      gameId: GAME_ID_SCHEMA,
    },
    async (args) => {
      const data = await postAction({ handler: "deleteFunScore", gameId: stripGamePrefix(args.gameId) });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- kineticist_update_play_log ---
  tool(
    "kineticist_update_play_log",
    `Update an existing play log row owned by the authenticated user. Use the playLogId that kineticist_log_play returned, or one from a prior list — these are NOT game ids. playedAt must be today or earlier. Pass any subset of fields to update; omitted fields are left untouched. ${writeNote}`,
    {
      playLogId: z.string().uuid().describe("Play log row UUID to update — not a game id."),
      playedAt: z.string().optional().describe("Play date, YYYY-MM-DD. Must be today or earlier."),
      dateKnown: z.boolean().optional(),
      locationId: z.string().uuid().nullable().optional(),
      locationText: z.string().max(200).nullable().optional(),
      note: z.string().max(500).nullable().optional(),
      score: z.number().int().min(0).nullable().optional().describe("Score on the machine, not a fun rating."),
      isReplay: z.boolean().optional(),
    },
    async (args) => {
      const data = await postAction({ handler: "updatePlayLog", ...args });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- kineticist_delete_play_log ---
  tool(
    "kineticist_delete_play_log",
    `Delete an existing play log row owned by the authenticated user. Use the play log id from a prior list — these are NOT game ids. Decrements the game's plays_count via the same DB trigger that powers undo_last_play. ${writeNote}`,
    {
      playLogId: z.string().uuid().describe("Play log row UUID to delete — not a game id."),
    },
    async (args) => {
      const data = await postAction({ handler: "deletePlayLog", playLogId: args.playLogId });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- kineticist_update_ownership_details ---
  tool(
    "kineticist_update_ownership_details",
    `Update the rich detail on the authenticated user's most-recent open ownership record for a game (purchase price, source, trade detail, trim, sale price). The user must currently own the game. Pass any subset of fields; omitted fields are left untouched. ${writeNote}`,
    {
      gameId: GAME_ID_SCHEMA,
      purchasePrice: z.number().min(0).optional().describe("USD."),
      purchaseSource: z.string().max(200).optional(),
      tradeDetail: z.string().max(500).optional(),
      trimId: z.string().uuid().optional().describe("Optional trim/edition UUID."),
      salePrice: z.number().min(0).optional().describe("USD. Only meaningful for previously-owned (closed) records."),
    },
    async (args) => {
      const data = await postAction({ handler: "updateOwnershipDetails", ...args, gameId: stripGamePrefix(args.gameId) });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- kineticist_submit_review ---
  tool(
    "kineticist_submit_review",
    `Save the authenticated user's review (fun score 1-100 + optional written body) for a game. Upserts on (game, user). The score is the same one kineticist_set_fun_score touches; submitting a review with score keeps both surfaces aligned. ${writeNote}`,
    {
      gameId: GAME_ID_SCHEMA,
      score: z.number().int().min(1).max(100),
      body: z.string().max(5000).optional().describe("Optional written review. Omit or empty string for score-only."),
    },
    async (args) => {
      const data = await postAction({ handler: "submitReview", ...args, gameId: stripGamePrefix(args.gameId) });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- kineticist_delete_review ---
  tool(
    "kineticist_delete_review",
    `Delete the authenticated user's review for a game. Errors if the user has no review on this game. The fun score recorded via kineticist_set_fun_score is NOT removed by this — call kineticist_delete_fun_score for that. ${writeNote}`,
    {
      gameId: GAME_ID_SCHEMA,
    },
    async (args) => {
      const data = await postAction({ handler: "deleteReview", gameId: stripGamePrefix(args.gameId) });
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- kineticist_get_my_state ---
  tool(
    "kineticist_get_my_state",
    "Get the authenticated user's engagement state for a game: owned, wishlist flags, play count, latest play, fun score, ownership details (trim, purchase price, acquired/removed dates). Read-only. Use after a write tool to verify.",
    {
      gameId: GAME_ID_SCHEMA,
    },
    async (args) => {
      const gameId = stripGamePrefix(args.gameId);
      const data = await api(`/api/v1/me/state?gameId=${encodeURIComponent(gameId)}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
    },
  );

  // --- get_market_data ---
  // Dark: registered only for a keyed caller the HTTP route has cleared.
  if (marketData && apiKey !== null) {
    tool(
      "get_market_data",
      MARKET_DATA_DESCRIPTION,
      {
        game: z.string().optional().describe("Game slug or ID. Leave out to get the list"),
        manufacturer: z.string().optional().describe("List only: games from this manufacturer, e.g. \"Stern\""),
        year: z.number().int().optional().describe("List only: games from this release year"),
        limit: z.number().int().min(1).max(50).optional().describe("List only: how many games to return, 1-50 (default 20)"),
      },
      async (args) => {
        type Body = { as_of?: string | null; stale?: boolean; tracked?: boolean; game?: Json | null; data?: Json[]; pagination?: { total?: number } };
        let body: Body;
        let note: string | undefined;
        if (args.game) {
          const { value, resolved } = await readGame(args.game, (id) => api(`/api/v1/games/${encodeURIComponent(id)}/market-data`));
          body = value as Body;
          if (resolved) note = resolvedGameNote(args.game, resolved);
          if (body.tracked === false) note = [note, MARKET_DATA_NO_DATA].filter(Boolean).join(" ");
        } else {
          body = (await api(`/api/v1/market-data?${query({ manufacturer: args.manufacturer, year: args.year, limit: args.limit ?? 20 })}`)) as Body;
        }
        const data = Array.isArray(body.data) ? body.data : [];
        if (body.stale) note = [note, marketDataStaleNote(body.as_of ?? null)].filter(Boolean).join(" ");
        const answer: Json = {
          as_of: body.as_of ?? null,
          stale: body.stale ?? false,
          count: data.length,
          total: body.pagination?.total ?? data.length,
          ...(body.game ? { game: body.game } : {}),
          data,
          ...(note ? { note } : {}),
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(answer, null, 2) }], structuredContent: answer };
      },
    );
  }

  // --- member tools (U7–U9), one module per area ---
  // Registered only while member sign-in is on (the hosted route passes
  // signIn then): with it off, the tool list is exactly what it was (KTD11).
  if (signIn) {
    const memberCtx: MemberToolContext = {
      tool,
      api,
      query,
      stripGamePrefix,
      gameIdSchema: GAME_ID_SCHEMA,
      writeNote,
      NotFoundError,
    };
    registerLibraryTools(memberCtx);
    registerListTools(memberCtx);
    registerSocialTools(memberCtx);
  }

  return server;
}
