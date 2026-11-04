import { performance } from "node:perf_hooks";
import { prisma, type PrismaClient } from "@suite/db";
import { redisHealthCheck } from "@suite/redis";
import {
  getAppVersion,
  getBuildTimestamp,
  getGitCommitSha,
  getNodeEnv,
} from "../../lib/env.js";
import {
  readQueueMetrics,
  summarizeQueueHealth,
  type EmailQueueClient,
  type QueueMetric,
} from "./queue-metrics.service.js";


/**
 * Platform health aggregation (FR-031 to FR-034).
 *
 * Probes live here rather than in the router so the readiness probe and the
 * operator health view share one bounded definition of "connected".
 */

export const DEFAULT_PROBE_TIMEOUT_MS = 150;
const API_SERVICE_NAME = "api";

export const HEALTH_STATES = ["healthy", "degraded", "unavailable"] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

export interface ProbeResult {
  readonly status: "connected" | "disconnected";
  readonly latencyMs: number;
  readonly error?: string;
}

export interface DependencyHealth {
  readonly name: string;
  readonly state: HealthState;
  readonly latencyMs: number | null;
  readonly lastCheckedAt: string;
  readonly detail: string;
}

export interface ServiceBuildIdentity {
  readonly name: string;
  readonly version: string;
  readonly buildId: string;
  readonly buildTimestamp: string;
  readonly environment: string;
}

export interface PlatformHealthSnapshot {
  readonly overall: HealthState;
  readonly dependencies: DependencyHealth[];
  readonly services: ServiceBuildIdentity[];
  readonly version: string;
  readonly buildTimestamp: string;
  readonly environment: string;
  readonly checkedAt: string;
}

const HEALTH_SEVERITY: Record<HealthState, number> = {
  healthy: 0,
  degraded: 1,
  unavailable: 2,
};

export async function measureEventLoopLag(): Promise<number> {
  const start = performance.now();
  await new Promise((resolve) => setImmediate(resolve));
  return Math.round((performance.now() - start) * 100) / 100;
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} probe timed out after ${timeoutMs}ms`)),
      timeoutMs
    );
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function disconnectDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function probeDatabase(
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS
): Promise<ProbeResult> {
  const start = performance.now();
  try {
    await withTimeout(prisma.$queryRaw`SELECT 1`, timeoutMs, "Database");
    return {
      status: "connected",
      latencyMs: Math.round((performance.now() - start) * 100) / 100,
    };
  } catch (error) {
    return {
      status: "disconnected",
      latencyMs: Math.round((performance.now() - start) * 100) / 100,
      error: disconnectDetail(error),
    };
  }
}

export async function probeRedis(
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS
): Promise<ProbeResult> {
  const start = performance.now();
  try {
    const result = await withTimeout(redisHealthCheck(), timeoutMs, "Redis");
    if (result.status === "healthy") {
      return { status: "connected", latencyMs: result.latencyMs };
    }
    return {
      status: "disconnected",
      latencyMs: Math.round((performance.now() - start) * 100) / 100,
      error: result.error,
    };
  } catch (error) {
    return {
      status: "disconnected",
      latencyMs: Math.round((performance.now() - start) * 100) / 100,
      error: disconnectDetail(error),
    };
  }
}

function probeDependency(
  name: string,
  probe: ProbeResult,
  description: string,
  checkedAt: Date
): DependencyHealth {
  if (probe.status === "connected") {
    return {
      name,
      state: "healthy",
      latencyMs: probe.latencyMs,
      lastCheckedAt: checkedAt.toISOString(),
      detail: description,
    };
  }
  return {
    name,
    state: "unavailable",
    latencyMs: probe.latencyMs,
    lastCheckedAt: checkedAt.toISOString(),
    detail: `${description}: ${probe.error ?? "unreachable"}`,
  };
}

function queueDependency(
  queues: readonly QueueMetric[],
  checkedAt: Date
): DependencyHealth {
  const summary = summarizeQueueHealth(queues);
  return {
    name: "background-processing",
    state: summary.state,
    latencyMs: null,
    lastCheckedAt: checkedAt.toISOString(),
    detail: summary.detail,
  };
}

/** The worst dependency state wins: unavailable beats degraded beats healthy. */
export function worstHealthState(dependencies: readonly DependencyHealth[]): HealthState {
  let worst: HealthState = "healthy";
  for (const dependency of dependencies) {
    if (HEALTH_SEVERITY[dependency.state] > HEALTH_SEVERITY[worst]) {
      worst = dependency.state;
    }
  }
  return worst;
}

function readServiceIdentity(): ServiceBuildIdentity {
  return {
    name: API_SERVICE_NAME,
    version: getAppVersion(),
    buildId: getGitCommitSha(),
    buildTimestamp: getBuildTimestamp(),
    environment: getNodeEnv(),
  };
}

export interface ReadPlatformHealthOptions {
  readonly platformPrisma: PrismaClient;
  readonly emailQueue: EmailQueueClient;
}

/** One bounded read of every dependency, with a last-checked time per row. */
export async function readPlatformHealth(
  options: ReadPlatformHealthOptions
): Promise<PlatformHealthSnapshot> {
  const checkedAt = new Date();
  const [database, cache] = await Promise.all([probeDatabase(), probeRedis()]);
  const queues = await readQueueMetrics({
    prisma: options.platformPrisma,
    now: checkedAt,
    emailQueue: options.emailQueue,
  });

  const dependencies: DependencyHealth[] = [
    probeDependency("database", database, "PostgreSQL core datastore", checkedAt),
    probeDependency("cache", cache, "Redis cache", checkedAt),
    queueDependency(queues.queues, checkedAt),
  ];
  const identity = readServiceIdentity();

  return {
    overall: worstHealthState(dependencies),
    dependencies,
    services: [identity],
    version: identity.version,
    buildTimestamp: identity.buildTimestamp,
    environment: identity.environment,
    checkedAt: checkedAt.toISOString(),
  };
}
