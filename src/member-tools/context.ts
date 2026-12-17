// What the member-tool modules get from the factory in server.ts. Each module
// (library, lists, social) registers its account tools through `tool`, so
// every one keeps the shared title, annotations, sign-in gate and not-found
// handling. Plan: docs/plans/2026-11-26-2306-feat-mcp-member-sign-in-and-parity-plan.md (U7–U9).

import type { ToolAnnotations, ToolCallback } from "@modelcontextprotocol/server";
import { z, type ZodRawShape } from "zod";

export type ToolMeta = { title: string } & Omit<ToolAnnotations, "title">;

export const READ: Omit<ToolAnnotations, "title"> = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
export const WRITE: Omit<ToolAnnotations, "title"> = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
// The two hints OpenAI's plugin review checks against what a tool does:
// destructiveHint for any write that deletes, overwrites what the member set
// before, or can't be taken back; openWorldHint for a write that other people
// see or act on: posts, lists, reviews, the public profile, likes, reactions,
// ratings that feed public totals, and reports sent to the editors.
export const OVERWRITES = { destructiveHint: true } as const;
export const PUBLISHES = { openWorldHint: true } as const;

export interface MemberToolContext {
  /** Register a tool; its name must have a TOOL_META entry (each module exports its own). */
  tool: <Shape extends ZodRawShape>(
    name: string,
    description: string,
    inputSchema: Shape,
    cb: ToolCallback<z.ZodObject<Shape>>,
    /** Extra tool _meta, e.g. the card page a tool's answers draw. */
    _meta?: Record<string, unknown>,
  ) => unknown;
  /** GET (or any method) a Kineticist API path; throws NotFoundError on 404, Error otherwise. */
  api: (path: string, init?: RequestInit) => Promise<unknown>;
  /** A query string from the arguments that were given (undefined ones dropped). */
  query: (params: Record<string, string | number | undefined>) => string;
  /** Raw game UUID from either form ("gm_<uuid>" or "<uuid>"). */
  stripGamePrefix: (id: string) => string;
  /** Zod schema for a game id argument (either form). */
  gameIdSchema: z.ZodString;
  /** Sentence appended to every write tool's description. */
  writeNote: string;
  /** Throw this for "that thing doesn't exist / isn't yours": the agent gets a tool error, not an exception. */
  NotFoundError: new (message: string) => Error;
}

/** A tool answer carrying JSON as text. */
export const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
