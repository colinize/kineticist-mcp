/**
 * Game lookups that forgive an agent's guess: other names for the id
 * argument, a name or guessed slug matched to the one game it clearly means,
 * and a miss that always says what to try next. Moved out of server.ts, which
 * re-exports these names.
 */
/** True when `id` is a game slug rather than a UUID, gm_ id or OPDB id, so
 *  it can be dropped into a page URL as is. */
export function looksLikeSlug(id: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)
    && !/^[0-9a-f]{8}-?[0-9a-f]{4}/.test(id);
}

/**
 * Search words for a game id that didn't resolve, or null when the id isn't a
 * guessed slug (a UUID, gm_ id or OPDB id). Agents often build a slug from
 * the name and year: "medieval-madness-1997" → "medieval madness",
 * "fallout" → "fallout".
 */
export function slugToSearchText(id: string): string | null {
  const trimmed = id.trim().toLowerCase();
  if (!looksLikeSlug(trimmed)) return null;
  const words = trimmed.replace(/-/g, " ").replace(/\s(?:19|20)\d\d$/, "").trim();
  return words.length >= 2 && /[a-z]/.test(words) ? words : null;
}

/** The year an agent tacked onto a guessed slug ("medieval-madness-1997" →
 *  1997), or null. Used to rank the suggestions, not to search. */
export function slugYear(id: string): number | null {
  const m = /-((?:19|20)\d\d)$/.exec(id.trim().toLowerCase());
  return m ? Number(m[1]) : null;
}

/** Games from the year the agent asked for go first; otherwise search order. */
export function rankByYear<T extends { year?: number | null }>(matches: T[], year: number | null): T[] {
  if (year == null) return matches;
  return [...matches.filter((g) => g.year === year), ...matches.filter((g) => g.year !== year)];
}

const normalizeName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * The one game a missed id clearly meant, or null. A guess resolves only when
 * exactly one search hit has the guessed name ("venom" → Venom), and, when the
 * guess carried a year, that game is from that year (or has none recorded).
 * Two games with the name and no year to tell them apart stay a miss, and the
 * agent gets the closest games to choose from instead.
 */
export function pickResolvedGame<T extends { slug: string; name?: string; year?: number | null }>(
  matches: T[],
  searchText: string,
  year: number | null,
): T | null {
  const wanted = normalizeName(searchText);
  const named = matches.filter((g) => typeof g.name === "string" && normalizeName(g.name) === wanted);
  if (year != null) {
    const fromYear = named.filter((g) => g.year === year);
    if (fromYear.length === 1) return fromYear[0];
    if (fromYear.length > 1) return null;
    return named.length === 1 && named[0].year == null ? named[0] : null;
  }
  return named.length === 1 ? named[0] : null;
}

/** The line a resolved guess carries, so the agent uses the real slug next time. */
export function resolvedGameNote(asked: string, slug: string): string {
  return `No game has the id "${asked}"; this is ${slug}, the only game by that name. Use ${slug} as the id next time.`;
}

// Other names agents give an argument. Prod 2026-11→12: four calls from real
// assistants to the game tools arrived with no `id`, the game sent under some
// other name, and one `get` came with no `url`. The schema agents see is
// unchanged (`id` and `url` stay required); these are mapped before it checks.
const GAME_ID_ALIASES = ["slug", "game", "game_id", "gameId", "game_slug", "gameSlug", "game_name", "name", "title", "opdb_id", "opdbId"] as const;
export const ARG_ALIASES: Record<string, Record<string, readonly string[]>> = {
  get_game_details: { id: GAME_ID_ALIASES },
  get_game_credits: { id: GAME_ID_ALIASES },
  list_game_files: { id: GAME_ID_ALIASES },
  get: { url: ["link", "href", "page", "page_url", "pageUrl", "path", "ref", "id", "slug"] },
};

// Arguments the analytics SDK adds to every tool; never a stand-in for another.
const INJECTED_ARGS = new Set(["context", "conversation_id", "llm_model"]);

/**
 * Fill a missing argument from another name an agent used for it: first a
 * known alias, then, when exactly one argument the tool doesn't take holds
 * text, that one. Anything else is left for the schema to reject as before.
 */
export function applyArgAliases(raw: unknown, aliases: Record<string, readonly string[]>, known: readonly string[]): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const args = { ...(raw as Record<string, unknown>) };
  const usable = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
  for (const [canonical, names] of Object.entries(aliases)) {
    if (usable(args[canonical])) continue;
    const alias = names.find((n) => usable(args[n]));
    if (alias) {
      args[canonical] = (args[alias] as string).trim();
      continue;
    }
    const strays = Object.keys(args).filter((k) => !known.includes(k) && !INJECTED_ARGS.has(k) && usable(args[k]));
    if (strays.length === 1) args[canonical] = (args[strays[0]] as string).trim();
  }
  return args;
}

/** A game name sent as an id ("Medieval Madness") in slug form, for the
 *  guessed-slug match in readGame; anything without spaces is left as it is. */
export function nameToSlug(id: string): string {
  const trimmed = id.trim();
  if (!/\s/.test(trimmed)) return trimmed;
  return trimmed.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// The public API's other id prefixes, for a game tool handed the wrong kind
// of id. Prod 2026-11-20: get_game_details got a manufacturer's mfr_ id and
// answered a bare not-found.
const OTHER_ID_KINDS: Record<string, string> = {
  mfr_: "a manufacturer id, not a game. Use search with type manufacturer, then get with its url.",
  prs_: "a person id, not a game. Use search with type person, then get with its url.",
  loc_: "a place-to-play id, not a game. Use where_to_play, or search with type location, then get with its url.",
  hyp_: "a Hype Index id, not a game. Use search with type hype, then get with its url.",
  mod_: "a mod id, not a game. Use search with type mod, then get with its url.",
  tag_: "a tag id, not a game.",
  fil_: "a file id, not a game. list_game_files with the game's slug lists its files.",
  trm_: "an edition id, not a game. Pass the game's slug as id; list_game_files takes an edition as machine.",
};

/** A game-id miss with no game close to it. */
export const NO_CLOSE_GAME = "No game is close to that id. Find the game with search_pinball_games (q: part of its name), then pass its slug as id.";

/** What kind of id this is when it isn't a game's, or null. */
export function otherIdKind(id: string): string | null {
  const prefix = Object.keys(OTHER_ID_KINDS).find((p) => id.trim().toLowerCase().startsWith(p));
  return prefix ? `"${id.trim()}" is ${OTHER_ID_KINDS[prefix]}` : null;
}

/** One line naming the closest games, for a game-id miss. */
export function closestGamesText(matches: { slug: string; name?: string; year?: number | null; manufacturer?: string | null }[]): string {
  const list = matches
    .map((g) => {
      const about = [g.name, g.manufacturer, g.year].filter((v) => v != null && v !== "").join(", ");
      return about ? `${g.slug} (${about})` : g.slug;
    })
    .join("; ");
  return `Closest games: ${list}. Call again with one of these slugs as id.`;
}
