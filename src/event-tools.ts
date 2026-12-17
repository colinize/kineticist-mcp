// The events finder (find_pinball_events), registered by createKineticistMCPServer
// only with its `events` option. Its title and hints are in server.ts
// OPTIONAL_TOOL_META, its output schema in OPTIONAL_OUTPUT_SCHEMAS. With
// `card` (the hosted server's `cards.events`) answers also carry the events
// card's data and point at the card page.
import { z } from "zod";
import { buildEventsCard, type EventsCardOptions } from "./cards.js";
import type { MemberToolContext } from "./member-tools/context.js";

type Json = Record<string, unknown>;

const str = z.string().nullish();
const num = z.number().nullish();
const loose = z.looseObject;

/** find_pinball_events's declared output (server.ts OPTIONAL_OUTPUT_SCHEMAS). */
export const FIND_EVENTS_OUTPUT_SCHEMA = loose({
  searched: str.describe("The place searched, in words"),
  from: str,
  to: str,
  total: num.describe("Dated events matching, across every page"),
  events: z
    .array(
      loose({
        name: str,
        series: str,
        kind: str,
        start_date: str,
        end_date: str,
        venue: str,
        city: str,
        region: str,
        country: str,
        circuits: z.array(z.string()).nullish(),
        distance_miles: num,
        results_url: str,
        links: loose({ page: str }).nullish(),
      }),
    )
    .nullish(),
  dates_tba: z.array(loose({ name: str, kind: str, expected: str, city: str, region: str, country: str, links: loose({ page: str }).nullish() })).nullish(),
  note: str,
});

export const FIND_EVENTS_DESCRIPTION =
  "Pinball shows, expos and circuit tournaments: \"pinball shows in Illinois next spring\", \"Stern Pro Circuit stops near Denver\", \"what pinball events are near 60601 in June?\". Finds events on Kineticist's calendar by place, dates, kind and circuit. `place` is a state, province or country (\"Illinois\", \"Ontario\", \"Sweden\") or a city or postal code to search around, 150 miles unless `radius_miles` says otherwise. Dates default to the next 12 months, and an event matches when any of its days fall in the window. Returns dated events soonest first with dates, venue, city, circuits, distance in miles when searching around a place, and `links.page`, the event's page on kineticist.com (link it, or pass it to `get` for the full page). It returns `limit` events at a time; when `total` is higher, call again with `offset` for the next page. `dates_tba` lists series that match but have no dates yet. The calendar lists shows and expos, and tournaments on the Stern Pro Circuit, the Pinburgh Tour, IFPA-certified events and IFPA championships. Leagues and other local tournaments aren't on it, so an event missing here may still be happening. When nothing matches, `note` says what was searched.";

/** server.ts's card helpers, passed in when the events card is on. */
export interface EventCardHooks {
  options: EventsCardOptions;
  withCard: (answer: unknown, card: () => unknown, structured?: boolean) => unknown;
  meta: Record<string, unknown> | undefined;
}

export function registerEventTools({ tool, api, query, card }: Pick<MemberToolContext, "tool" | "api" | "query"> & { card?: EventCardHooks }): void {
  tool(
    "find_pinball_events",
    FIND_EVENTS_DESCRIPTION,
      {
        place: z.string().min(1).max(80).optional().describe("A state, province or country (\"Illinois\", \"Sweden\"), or a city or postal code to search around (\"Chicago\", \"Portland, OR\", \"60601\")"),
        country: z.string().length(2).optional().describe("Two-letter country code for a postal code outside the US (gb, ca, de…). Default us."),
        radius_miles: z.number().min(1).max(1000).optional().describe("Search this many miles around place (default 150)"),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("First day, YYYY-MM-DD (default today)"),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Last day, YYYY-MM-DD (default 12 months from today)"),
        kind: z.enum(["show", "tournament"]).optional().describe("Only shows and expos, or only tournaments"),
        circuit: z.enum(["stern-pro-circuit", "pinburgh-tour", "ifpa-certified", "ifpa-championship"]).optional().describe("Only events on this circuit"),
        limit: z.number().int().min(1).max(50).optional().describe("How many events to return, 1-50 (default 20)"),
        offset: z.number().int().min(0).optional().describe("Skip this many events, to page through a long list (default 0)"),
      },
    async (args) => {
      type Body = { data?: Json[]; pagination?: { total?: number }; searched?: string; from?: string; to?: string; dates_tba?: Json[]; note?: string };
      const body = (await api(
        `/api/v1/events?${query({ place: args.place, country: args.country, radius_miles: args.radius_miles, from: args.from, to: args.to, kind: args.kind, circuit: args.circuit, limit: args.limit ?? 20, offset: args.offset })}`,
      )) as Body;
      const answer: Json = {
        searched: body.searched ?? args.place ?? "anywhere",
        from: body.from ?? null,
        to: body.to ?? null,
        total: body.pagination?.total ?? body.data?.length ?? 0,
        events: body.data ?? [],
        dates_tba: body.dates_tba ?? [],
        ...(body.note ? { note: body.note } : {}),
      };
      if (card) return card.withCard(answer, () => buildEventsCard(answer, args, card.options), true) as { content: { type: "text"; text: string }[] };
      return { content: [{ type: "text" as const, text: JSON.stringify(answer, null, 2) }], structuredContent: answer };
    },
    card?.meta,
  );
}
