import { Prisma, type FeatureFlag, type PrismaClient } from "@suite/db";
import { PLATFORM_ERROR_CODE } from "@suite/core";
import { ConflictError, NotFoundError } from "@suite/core/errors";
import { invalidateFlagCache } from "@suite/flags";
import { redis } from "@suite/redis";
import type {
  CreateFlagInput,
  UpdateFlagInput,
} from "../../routes/admin/flags.schema.js";

/**
 * Platform flag lifecycle (T064/T066).
 *
 * Creation always ships the flag off, every mutation writes its domain audit
 * row in the same transaction, and a flag that has expired can never be turned
 * back on. The service takes the Platform runtime identity; it never uses the
 * owner connection.
 */

export interface FlagRecord {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly description: string | null;
  readonly environment: string;
  readonly isEnabled: boolean;
  readonly defaultEnabled: boolean;
  readonly version: number;
  readonly metadata: Record<string, unknown> | null;
  readonly owner: string | null;
  readonly expiresAt: string | null;
  readonly removalTicket: string | null;
  readonly isExpired: boolean;
  readonly lifecycleComplete: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FlagActor {
  readonly operatorId: string;
}

function isExpired(expiresAt: Date | null): boolean {
  return expiresAt !== null && expiresAt.getTime() <= Date.now();
}

export function serializeFlag(flag: FeatureFlag): FlagRecord {
  return {
    id: flag.id,
    key: flag.key,
    name: flag.name,
    description: flag.description,
    environment: flag.environment,
    isEnabled: flag.isEnabled,
    defaultEnabled: flag.defaultEnabled,
    version: flag.version,
    metadata: (flag.metadata as Record<string, unknown>) ?? null,
    owner: flag.owner,
    expiresAt: flag.expiresAt?.toISOString() ?? null,
    removalTicket: flag.removalTicket,
    isExpired: isExpired(flag.expiresAt),
    lifecycleComplete:
      flag.owner !== null &&
      flag.expiresAt !== null &&
      flag.removalTicket !== null,
    createdAt: flag.createdAt.toISOString(),
    updatedAt: flag.updatedAt.toISOString(),
  };
}

interface AuditWrite {
  readonly flag: FeatureFlag;
  readonly previousState: Prisma.InputJsonValue;
  readonly newState: Prisma.InputJsonValue;
  readonly reason: string;
  readonly actor: FlagActor;
}

async function writeAuditLog(
  tx: Prisma.TransactionClient,
  write: AuditWrite
): Promise<void> {
  await tx.featureFlagAuditLog.create({
    data: {
      flagId: write.flag.id,
      flagKey: write.flag.key,
      environment: write.flag.environment,
      actorUserId: write.actor.operatorId,
      actorEmail: null,
      source: "API",
      previousState: write.previousState,
      newState: write.newState,
      reason: write.reason,
    },
  });
}

function flagSnapshot(flag: FeatureFlag): Prisma.InputJsonValue {
  return serializeFlag(flag) as unknown as Prisma.InputJsonValue;
}

function mapWriteError(error: unknown): unknown {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  ) {
    return new ConflictError(
      "A flag with this key already exists in this environment.",
      { code: PLATFORM_ERROR_CODE.FLAG_EXISTS }
    );
  }
  return error;
}

function assertCanEnable(
  existing: FeatureFlag,
  input: UpdateFlagInput
): void {
  const owner = input.owner ?? existing.owner;
  const expiresAt = input.expiresAt ?? existing.expiresAt?.toISOString() ?? null;
  const removalTicket = input.removalTicket ?? existing.removalTicket;

  if (owner === null || expiresAt === null || removalTicket === null) {
    throw new ConflictError(
      "This flag has no owner, expiry or removal ticket. Supply all three before enabling it.",
      { code: PLATFORM_ERROR_CODE.FLAG_LIFECYCLE_INCOMPLETE }
    );
  }
  if (Date.parse(expiresAt) <= Date.now()) {
    throw new ConflictError(
      "This flag has expired. Extend its expiry before enabling it.",
      { code: PLATFORM_ERROR_CODE.FLAG_EXPIRED }
    );
  }
}

function buildUpdatePatch(
  existing: FeatureFlag,
  input: UpdateFlagInput
): Prisma.FeatureFlagUpdateManyMutationInput {
  const patch: Prisma.FeatureFlagUpdateManyMutationInput = {
    version: existing.version + 1,
  };
  if (input.isEnabled !== undefined) patch.isEnabled = input.isEnabled;
  if (input.defaultEnabled !== undefined) patch.defaultEnabled = input.defaultEnabled;
  if (input.description !== undefined) patch.description = input.description;
  if (input.owner !== undefined) patch.owner = input.owner;
  if (input.expiresAt !== undefined) patch.expiresAt = new Date(input.expiresAt);
  if (input.removalTicket !== undefined) patch.removalTicket = input.removalTicket;
  return patch;
}

export class AdminFlagsService {
  constructor(private readonly prisma: PrismaClient) {}

  async listFlags(environment?: string): Promise<FlagRecord[]> {
    const flags = await this.prisma.featureFlag.findMany({
      where: environment === undefined ? undefined : { environment },
      orderBy: [{ environment: "asc" }, { key: "asc" }],
    });
    return flags.map(serializeFlag);
  }

  async createFlag(input: CreateFlagInput, actor: FlagActor): Promise<FlagRecord> {
    try {
      const flag = await this.prisma.$transaction(async (tx) => {
        const created = await tx.featureFlag.create({
          data: {
            key: input.key,
            name: input.name,
            description: input.description ?? null,
            environment: input.environment,
            isEnabled: false,
            defaultEnabled: false,
            owner: input.owner,
            expiresAt: new Date(input.expiresAt),
            removalTicket: input.removalTicket,
            metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
          },
        });
        await writeAuditLog(tx, {
          flag: created,
          previousState: {},
          newState: flagSnapshot(created),
          reason: "Flag created via Platform API",
          actor,
        });
        return created;
      });

      await invalidateFlagCache(redis, flag.environment, flag.key);
      return serializeFlag(flag);
    } catch (error) {
      throw mapWriteError(error);
    }
  }

  async updateFlag(
    key: string,
    environment: string,
    input: UpdateFlagInput,
    actor: FlagActor
  ): Promise<FlagRecord> {
    const existing = await this.prisma.featureFlag.findUnique({
      where: { environment_key: { environment, key } },
    });
    if (existing === null) {
      throw new NotFoundError("Feature flag '" + key + "' does not exist.", {
        code: PLATFORM_ERROR_CODE.FLAG_NOT_FOUND,
      });
    }
    if (existing.version !== input.expectedVersion) {
      throw new ConflictError(
        "Expected version " +
          input.expectedVersion +
          " but the current version is " +
          existing.version +
          ". Reload and retry.",
        { code: PLATFORM_ERROR_CODE.FLAG_VERSION_CONFLICT }
      );
    }
    if (input.isEnabled ?? existing.isEnabled) {
      assertCanEnable(existing, input);
    }

    const patch = buildUpdatePatch(existing, input);
    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.featureFlag.updateMany({
        where: { id: existing.id, version: existing.version },
        data: patch,
      });
      if (result.count === 0) {
        throw new ConflictError(
          "The flag changed while this request was in flight. Reload and retry.",
          { code: PLATFORM_ERROR_CODE.FLAG_VERSION_CONFLICT }
        );
      }
      const current = await tx.featureFlag.findUniqueOrThrow({
        where: { id: existing.id },
      });
      await writeAuditLog(tx, {
        flag: current,
        previousState: flagSnapshot(existing),
        newState: flagSnapshot(current),
        reason: input.reason ?? "Flag updated via Platform API",
        actor,
      });
      return current;
    });

    await invalidateFlagCache(redis, updated.environment, updated.key);
    return serializeFlag(updated);
  }
}

export function createAdminFlagsService(prisma: PrismaClient): AdminFlagsService {
  return new AdminFlagsService(prisma);
}
