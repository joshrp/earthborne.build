import { z } from "zod";
import { CampaignSchema } from "../schemas/campaign.schema.ts";
import { DeckSchema, idSchema } from "../schemas/deck.schema.ts";

export const SyncEntityTypeSchema = z.enum(["deck", "campaign", "folder"]);
export type SyncEntityType = z.infer<typeof SyncEntityTypeSchema>;

// Envelopes: what `data` contains per entity type.
export const DeckEnvelopeSchema = z.object({
  deck: DeckSchema,
  history: z.array(idSchema).default([]), // data.history[deck.id]
  folder_id: z.string().nullish(), // data.deckFolders[deck.id]
});
export type DeckEnvelope = z.infer<typeof DeckEnvelopeSchema>;

export const CampaignEnvelopeSchema = z.object({ campaign: CampaignSchema });
export type CampaignEnvelope = z.infer<typeof CampaignEnvelopeSchema>;

export const FolderEnvelopeSchema = z.object({
  folder: z.object({
    id: z.string(),
    name: z.string(),
    icon: z.string().nullish(),
    color: z.string().nullish(),
    parent_id: z.string().nullish(),
  }),
});
export type FolderEnvelope = z.infer<typeof FolderEnvelopeSchema>;

export const SyncPushRequestSchema = z.object({
  entities: z
    .array(
      z.object({
        type: SyncEntityTypeSchema,
        id: z.string(),
        base_revision: z.number().nullable(), // null = client believes it's new
        deleted: z.boolean().default(false),
        schema_version: z.number(),
        date_update: z.string().nullish(),
        data: z.unknown().nullish(), // validated per-type server-side
      }),
    )
    .max(50),
});
export type SyncPushRequest = z.infer<typeof SyncPushRequestSchema>;

export const SyncPushResponseSchema = z.object({
  results: z.array(
    z.object({
      type: SyncEntityTypeSchema,
      id: z.string(),
      // "too_large": entity exceeded the per-entity size cap (task 4.4) and
      // was not written; revision/seq are 0. The rest of the batch still
      // applies, so this fails loudly without wedging the whole push.
      status: z.enum(["ok", "conflict", "too_large"]),
      revision: z.number(),
      seq: z.number(),
      // present on conflict so the client can resolve without a second request:
      current: z.unknown().nullish(),
      current_deleted: z.boolean().nullish(),
      current_date_update: z.string().nullish(),
      current_schema_version: z.number().nullish(),
      // human-readable detail, currently only set for "too_large":
      message: z.string().nullish(),
    }),
  ),
  cursor: z.number(), // account's latest seq after this push
});
export type SyncPushResponse = z.infer<typeof SyncPushResponseSchema>;

export const SyncChangesResponseSchema = z.object({
  changes: z.array(
    z.object({
      type: SyncEntityTypeSchema,
      id: z.string(),
      revision: z.number(),
      seq: z.number(),
      deleted: z.boolean(),
      schema_version: z.number(),
      data: z.unknown().nullish(),
    }),
  ),
  cursor: z.number(),
});
export type SyncChangesResponse = z.infer<typeof SyncChangesResponseSchema>;
