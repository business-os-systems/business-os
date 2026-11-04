import type { PrismaClient } from "@suite/db";
import { EMAIL_QUEUE_NAME, getEmailQueue } from "@suite/redis";

/**
 * Queue telemetry for the operator control plane (FR-033, R13).
 *
 * The registry is the one place a new queue is declared. A queue that cannot
 * be read is reported as unavailable rather than silently omitted, so the
 * health view can name the failing dependency.
 */

export const QUEUE_STATES = ["healthy", "degraded", "unavailable"] as const;
export type QueueState = (typeof QUEUE_STATES)[number];

export const QUEUE_KINDS = ["bullmq", "outbox"] as const;
export type QueueKind = (typeof QUEUE_KINDS)[number];

export interface QueueMetric {
  readonly name: string;
  readonly kind: QueueKind;
  readonly waiting: number;
  readonly active: number;
  readonly failed: number;
  readonly delayed: number;
  readonly oldestFailedAgeMs: number | null;
  readonly state: QueueState;
  readonly detail: string;
}

export interface QueueMetricsSnapshot {
  readonly queues: QueueMetric[];
  readonly checkedAt: string;
}

export interface QueueHealthSummary {
  readonly state: QueueState;
  readonly detail: string;
}

export type EmailQueueClient = ReturnType<typeof getEmailQueue>;

const OUTBOX_QUEUE_NAME = "platform-outbox";

function emptyMetric(name: string, kind: QueueKind, detail: string): QueueMetric {
  return {
    name,
    kind,
    waiting: 0,
    active: 0,
    failed: 0,
    delayed: 0,
    oldestFailedAgeMs: null,
    state: "unavailable",
    detail,
  };
}

function failureAgeMs(timestamp: number, now: Date): number | null {
  if (!Number.isFinite(timestamp)) {
    return null;
  }
  return Math.max(0, now.getTime() - timestamp);
}

/** Reads BullMQ counts and the age of the oldest failed job. */
export async function readBullQueueMetrics(
  queue: EmailQueueClient,
  now: Date
): Promise<QueueMetric> {
  try {
    const counts = await queue.getJobCounts("waiting", "active", "failed", "delayed");
    const failed = counts.failed ?? 0;
    const oldest = failed > 0 ? await queue.getJobs(["failed"], 0, 0, true) : [];
    const oldestFailedAgeMs = failureAgeMs(oldest[0]?.timestamp ?? Number.NaN, now);

    return {
      name: EMAIL_QUEUE_NAME,
      kind: "bullmq",
      waiting: counts.waiting ?? 0,
      active: counts.active ?? 0,
      failed,
      delayed: counts.delayed ?? 0,
      oldestFailedAgeMs,
      state: failed > 0 ? "degraded" : "healthy",
      detail: failed > 0 ? `${failed} failed email job(s)` : "Connected",
    };
  } catch (error) {
    return emptyMetric(
      EMAIL_QUEUE_NAME,
      "bullmq",
      error instanceof Error ? error.message : String(error)
    );
  }
}

interface OutboxCounts {
  readonly waiting: number;
  readonly active: number;
  readonly failed: number;
}

function countStatus(
  groups: ReadonlyArray<{ readonly status: string; readonly _count: { readonly _all: number } }>,
  status: string
): number {
  return groups.find((group) => group.status === status)?._count._all ?? 0;
}

async function readOutboxCounts(prisma: PrismaClient): Promise<OutboxCounts> {
  const groups = await prisma.outboxEvent.groupBy({
    by: ["status"],
    _count: { _all: true },
  });
  return {
    waiting: countStatus(groups, "PENDING"),
    active: countStatus(groups, "PROCESSING"),
    failed: countStatus(groups, "DEAD"),
  };
}

/** Reads the transactional outbox, whose DEAD rows are the dead-letter store. */
export async function readOutboxQueueMetrics(
  prisma: PrismaClient,
  now: Date
): Promise<QueueMetric> {
  try {
    const [counts, oldestFailed] = await Promise.all([
      readOutboxCounts(prisma),
      prisma.outboxEvent.findFirst({
        where: { status: "DEAD" },
        orderBy: { createdAt: "asc" },
        select: { createdAt: true },
      }),
    ]);
    const oldestFailedAgeMs =
      oldestFailed === null ? null : failureAgeMs(oldestFailed.createdAt.getTime(), now);

    return {
      name: OUTBOX_QUEUE_NAME,
      kind: "outbox",
      waiting: counts.waiting,
      active: counts.active,
      failed: counts.failed,
      delayed: 0,
      oldestFailedAgeMs,
      state: counts.failed > 0 ? "degraded" : "healthy",
      detail:
        counts.failed > 0
          ? `${counts.failed} dead-lettered event(s)`
          : "Connected",
    };
  } catch (error) {
    return emptyMetric(
      OUTBOX_QUEUE_NAME,
      "outbox",
      error instanceof Error ? error.message : String(error)
    );
  }
}

export interface ReadQueueMetricsOptions {
  readonly prisma: PrismaClient;
  readonly now: Date;
  readonly emailQueue: EmailQueueClient;
}

/** Collects every registered queue in one bounded snapshot. */
export async function readQueueMetrics(
  options: ReadQueueMetricsOptions
): Promise<QueueMetricsSnapshot> {
  const queues = await Promise.all([
    readBullQueueMetrics(options.emailQueue, options.now),
    readOutboxQueueMetrics(options.prisma, options.now),
  ]);
  return { queues, checkedAt: options.now.toISOString() };
}

/** Folds queue metrics into one background-processing health state (FR-032). */
export function summarizeQueueHealth(
  queues: readonly QueueMetric[]
): QueueHealthSummary {
  const unavailable = queues.filter((queue) => queue.state === "unavailable");
  if (unavailable.length === queues.length) {
    return {
      state: "unavailable",
      detail: `No queue backend reachable: ${unavailable.map((queue) => queue.name).join(", ")}`,
    };
  }
  if (unavailable.length > 0) {
    return {
      state: "degraded",
      detail: `Queue unavailable: ${unavailable.map((queue) => queue.name).join(", ")}`,
    };
  }

  const failed = queues.reduce((total, queue) => total + queue.failed, 0);
  if (failed > 0) {
    const oldest = Math.max(
      ...queues.map((queue) => queue.oldestFailedAgeMs ?? 0)
    );
    return {
      state: "degraded",
      detail: `${failed} failed item(s); oldest failure ${Math.round(oldest / 1000)}s old`,
    };
  }

  return { state: "healthy", detail: "All queues connected with no failed items" };
}
