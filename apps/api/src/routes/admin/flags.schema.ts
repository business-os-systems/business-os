import { z } from "@hono/zod-openapi";
import { FLAG_ENVIRONMENTS } from "@suite/flags";

/** Platform flag boundary schemas (T064/T066). Validation happens here once. */

export const flagEnvironmentSchema = z.enum(FLAG_ENVIRONMENTS);

export const flagKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9_.-]+$/, "Flag key must be lowercase letters, digits, dots, underscores or hyphens.");

const futureIsoDateSchema = z
  .string()
  .datetime()
  .refine(
    (value) => Date.parse(value) > Date.now(),
    "Expiry must be a future ISO 8601 timestamp."
  );

const removalTicketSchema = z
  .string()
  .trim()
  .max(128)
  .regex(/^#\d+$/, "Removal ticket must be an issue reference such as #224.");

export const flagKeyParamSchema = z.object({ key: flagKeySchema });

export const listFlagsQuerySchema = z.object({
  environment: flagEnvironmentSchema.optional(),
});

export const flagEnvironmentQuerySchema = z.object({
  environment: flagEnvironmentSchema,
});

export const createFlagBodySchema = z
  .object({
    key: flagKeySchema,
    name: z.string().trim().min(1).max(128),
    description: z.string().trim().max(255).optional(),
    environment: flagEnvironmentSchema,
    owner: z.string().trim().min(1).max(128),
    expiresAt: futureIsoDateSchema,
    removalTicket: removalTicketSchema,
    metadata: z.record(z.unknown()).optional(),
  })
  .strict();

export const updateFlagBodySchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    isEnabled: z.boolean().optional(),
    defaultEnabled: z.boolean().optional(),
    description: z.string().trim().max(255).optional(),
    owner: z.string().trim().min(1).max(128).optional(),
    expiresAt: futureIsoDateSchema.optional(),
    removalTicket: removalTicketSchema.optional(),
    reason: z.string().trim().min(3).max(255).optional(),
  })
  .strict();

export type CreateFlagInput = z.infer<typeof createFlagBodySchema>;
export type UpdateFlagInput = z.infer<typeof updateFlagBodySchema>;

export const flagSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  environment: z.string(),
  isEnabled: z.boolean(),
  defaultEnabled: z.boolean(),
  version: z.number().int(),
  metadata: z.record(z.unknown()).nullable(),
  owner: z.string().nullable(),
  expiresAt: z.string().nullable(),
  removalTicket: z.string().nullable(),
  isExpired: z.boolean(),
  lifecycleComplete: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
