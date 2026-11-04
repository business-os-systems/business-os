import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  PLATFORM_CAPABILITIES,
  RATE_LIMITS,
  createSuccessResponseBody,
} from "@suite/core";
import { getEmailQueue, redis } from "@suite/redis";
import { createPlatformCapabilityGuard } from "../../middleware/platform-capability.js";
import { rateLimitMiddleware } from "../../middleware/rate-limit.js";
import { getControlSessionSecret } from "../../lib/platform-env.js";
import { getPlatformPrismaClient } from "../../lib/platform-db.js";
import {
  HEALTH_STATES,
  readPlatformHealth,
} from "../../services/admin/health.service.js";
import {
  QUEUE_KINDS,
  QUEUE_STATES,
  readQueueMetrics,
} from "../../services/admin/queue-metrics.service.js";
import { envelope, errorResponses, platformValidationHook } from "./openapi-shared.js";

const PLATFORM_TELEMETRY = PLATFORM_CAPABILITIES.TELEMETRY_READ.code;

const dependencyHealthSchema = z.object({
  name: z.string(),
  state: z.enum(HEALTH_STATES),
  latencyMs: z.number().nullable(),
  lastCheckedAt: z.string().datetime(),
  detail: z.string(),
});

const serviceBuildIdentitySchema = z.object({
  name: z.string(),
  version: z.string(),
  buildId: z.string(),
  buildTimestamp: z.string(),
  environment: z.string(),
});

const platformHealthSchema = z.object({
  overall: z.enum(HEALTH_STATES),
  dependencies: z.array(dependencyHealthSchema),
  services: z.array(serviceBuildIdentitySchema),
  version: z.string(),
  buildTimestamp: z.string(),
  environment: z.string(),
  checkedAt: z.string().datetime(),
});

const queueMetricSchema = z.object({
  name: z.string(),
  kind: z.enum(QUEUE_KINDS),
  waiting: z.number().int().nonnegative(),
  active: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  delayed: z.number().int().nonnegative(),
  oldestFailedAgeMs: z.number().int().nonnegative().nullable(),
  state: z.enum(QUEUE_STATES),
  detail: z.string(),
});

const queueMetricsSchema = z.object({
  queues: z.array(queueMetricSchema),
  checkedAt: z.string().datetime(),
});

const healthRoute = createRoute({
  method: "get",
  path: "/system/health",
  tags: ["Platform System"],
  summary: "Read aggregate platform health",
  description:
    "Probes the core datastore, cache and background processing, and reports the deployed API build. Each dependency carries its own last-checked time and an unambiguous state.",
  responses: {
    200: {
      description: "Aggregate platform health",
      content: { "application/json": { schema: envelope(platformHealthSchema) } },
    },
    ...errorResponses,
  },
});

const queuesRoute = createRoute({
  method: "get",
  path: "/system/queues",
  tags: ["Platform System"],
  summary: "Read queue backlog and failure counts",
  description:
    "Returns the registered queues with waiting, active, failed and delayed counts, the age of the oldest failed item, and a per-queue state.",
  responses: {
    200: {
      description: "Queue metrics",
      content: { "application/json": { schema: envelope(queueMetricsSchema) } },
    },
    ...errorResponses,
  },
});

export const platformSystemRouter = new OpenAPIHono({
  defaultHook: platformValidationHook,
});

platformSystemRouter.use(
  "*",
  rateLimitMiddleware({
    limit: RATE_LIMITS.MAX_TELEMETRY_READS_PER_MINUTE,
    windowSeconds: RATE_LIMITS.WINDOW_1_MIN_SECONDS,
    keyPrefix: "rl:admin:system",
    failureMode: "closed",
  })
);

let capabilityGuard: ReturnType<typeof createPlatformCapabilityGuard> | null = null;

function systemCapabilityGuard() {
  capabilityGuard ??= createPlatformCapabilityGuard({
    prisma: getPlatformPrismaClient(),
    redis,
    secret: getControlSessionSecret(),
    capability: PLATFORM_TELEMETRY,
  });
  return capabilityGuard;
}

platformSystemRouter.use("*", (c, next) => systemCapabilityGuard()(c, next));

function requestId(c: { get: (key: string) => unknown }): string {
  const value = c.get("requestId");
  return typeof value === "string" ? value : "unknown";
}

platformSystemRouter.openapi(healthRoute, async (c) => {
  const data = await readPlatformHealth({
    platformPrisma: getPlatformPrismaClient(),
    emailQueue: getEmailQueue(),
  });
  return c.json(createSuccessResponseBody({ data, requestId: requestId(c) }), 200);
});

platformSystemRouter.openapi(queuesRoute, async (c) => {
  const data = await readQueueMetrics({
    prisma: getPlatformPrismaClient(),
    now: new Date(),
    emailQueue: getEmailQueue(),
  });
  return c.json(createSuccessResponseBody({ data, requestId: requestId(c) }), 200);
});
