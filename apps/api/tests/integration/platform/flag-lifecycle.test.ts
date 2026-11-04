import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPlatformPrismaClient, type PrismaClient } from "@suite/db";
import {
  PLATFORM_CAPABILITIES,
  PLATFORM_ERROR_CODE,
} from "@suite/core";
import {
  CONTROL_SESSION_COOKIE_NAME,
  issueControlSession,
} from "@suite/auth/platform";
import { platformFlagsRouter } from "../../../src/routes/admin/flags.js";
import { globalErrorHandler } from "../../../src/middleware/error-handler.js";
import { clearRateLimitStore } from "../../../src/middleware/rate-limit.js";
import { loadPlatformTestEnv } from "../../helpers/platform-env.js";
import {
  createPlatformOwnerTestClient,
  createPlatformTestClient,
  platformIntegrationTestsEnabled,
} from "../../helpers/platform-db.js";

loadPlatformTestEnv();

const secret = process.env.CONTROL_SESSION_SECRET;
const enabled = platformIntegrationTestsEnabled() && Boolean(secret);
const tenantUrl = process.env.TENANT_DATABASE_URL;

type ProblemBody = { type: string; status: number; code: string };
type FlagBody = {
  data: {
    key: string;
    isEnabled: boolean;
    defaultEnabled: boolean;
    version: number;
    owner: string | null;
    expiresAt: string | null;
    removalTicket: string | null;
    isExpired: boolean;
    lifecycleComplete: boolean;
  };
};

describe.skipIf(!enabled)("Platform flag lifecycle", () => {
  const suffix = Date.now().toString(36);
  const keyPrefix = `flag_${suffix}_`;
  const operatorIds: string[] = [];
  let platformPrisma: PrismaClient;
  let ownerPrisma: PrismaClient;
  let managerToken: string;
  let readerToken: string;
  let keyCounter = 0;

  function nextKey(label: string): string {
    keyCounter += 1;
    return `${keyPrefix}${label}_${keyCounter}`;
  }

  function expiry(): string {
    return new Date(Date.now() + 86_400_000).toISOString();
  }

  function createBody(key: string, overrides: Record<string, unknown> = {}) {
    return {
      key,
      name: "Lifecycle test flag",
      environment: "development",
      owner: "platform@example.com",
      expiresAt: expiry(),
      removalTicket: "#224",
      ...overrides,
    };
  }

  async function createOperator(capabilities: readonly string[]): Promise<string> {
    const operator = await platformPrisma.platformOperator.create({
      data: {
        email: `flag-lifecycle-${suffix}-${operatorIds.length}@example.com`,
        displayName: "Flag contract",
        status: "ACTIVE",
        mfaEnrolled: true,
      },
    });
    operatorIds.push(operator.id);
    for (const capability of capabilities) {
      await platformPrisma.operatorCapability.create({
        data: { operatorId: operator.id, capability },
      });
    }
    const session = await issueControlSession({
      prisma: platformPrisma,
      secret: secret ?? "",
      operatorId: operator.id,
    });
    return session.token;
  }

  function request(
    method: string,
    path: string,
    token: string,
    body?: Record<string, unknown>
  ): Promise<Response> {
    return Promise.resolve(
      platformFlagsRouter.request(path, {
        method,
        headers: {
          "Content-Type": "application/json",
          Cookie: `${CONTROL_SESSION_COOKIE_NAME}=${token}`,
          "X-Forwarded-For": "198.51.100.14",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    );
  }

  async function problem(response: Response): Promise<ProblemBody> {
    expect(response.headers.get("content-type")).toContain("application/problem+json");
    return (await response.json()) as ProblemBody;
  }

  async function createFlag(key: string): Promise<FlagBody> {
    const response = await request("POST", "/flags", managerToken, createBody(key));
    expect(response.status).toBe(201);
    return (await response.json()) as FlagBody;
  }

  beforeAll(async () => {
    platformFlagsRouter.onError(globalErrorHandler);
    platformPrisma = createPlatformTestClient();
    ownerPrisma = createPlatformOwnerTestClient();
    await clearRateLimitStore("rl:admin:flags");
    managerToken = await createOperator([PLATFORM_CAPABILITIES.FLAGS_MANAGE.code]);
    readerToken = await createOperator([PLATFORM_CAPABILITIES.TELEMETRY_READ.code]);
  });

  afterAll(async () => {
    await ownerPrisma.featureFlag.deleteMany({
      where: { key: { startsWith: keyPrefix } },
    });
    await ownerPrisma.operatorCapability.deleteMany({
      where: { operatorId: { in: operatorIds } },
    });
    await ownerPrisma.platformOperator.deleteMany({
      where: { id: { in: operatorIds } },
    });
    await platformPrisma.$disconnect();
    await ownerPrisma.$disconnect();
  });

  it("creates a flag off with lifecycle metadata and writes its audit row", async () => {
    const key = nextKey("create");
    const body = await createFlag(key);

    expect(body.data).toMatchObject({
      key,
      isEnabled: false,
      defaultEnabled: false,
      version: 1,
      owner: "platform@example.com",
      removalTicket: "#224",
      lifecycleComplete: true,
      isExpired: false,
    });

    const audit = await ownerPrisma.featureFlagAuditLog.findMany({
      where: { flagKey: key },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.source).toBe("API");
    expect(audit[0]?.actorUserId).toBeDefined();
  });

  it("refuses creation without owner, expiry and removal ticket", async () => {
    const response = await request("POST", "/flags", managerToken, {
      key: nextKey("incomplete"),
      name: "Incomplete flag",
      environment: "development",
    });
    expect(response.status).toBe(422);
    expect((await problem(response)).status).toBe(422);
  });

  it("enables a complete flag and audits the update", async () => {
    const key = nextKey("enable");
    await createFlag(key);

    const response = await request("PATCH", `/flags/${key}?environment=development`, managerToken, {
      expectedVersion: 1,
      isEnabled: true,
      reason: "Enable for the rollout",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as FlagBody;
    expect(body.data).toMatchObject({ isEnabled: true, version: 2 });

    const audit = await ownerPrisma.featureFlagAuditLog.findMany({
      where: { flagKey: key },
      orderBy: { createdAt: "asc" },
    });
    expect(audit).toHaveLength(2);
    expect(audit[1]?.reason).toBe("Enable for the rollout");
  });

  it("refuses to enable an expired flag", async () => {
    const key = nextKey("expired");
    await createFlag(key);
    await ownerPrisma.featureFlag.updateMany({
      where: { key },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    const response = await request("PATCH", `/flags/${key}?environment=development`, managerToken, {
      expectedVersion: 1,
      isEnabled: true,
    });
    expect(response.status).toBe(409);
    expect(await problem(response)).toMatchObject({
      status: 409,
      code: PLATFORM_ERROR_CODE.FLAG_EXPIRED,
      type: "/errors/flag-expired",
    });
  });

  it("rejects a stale expected version", async () => {
    const key = nextKey("stale");
    await createFlag(key);

    const response = await request("PATCH", `/flags/${key}?environment=development`, managerToken, {
      expectedVersion: 99,
      isEnabled: false,
    });
    expect(response.status).toBe(409);
    expect(await problem(response)).toMatchObject({
      code: PLATFORM_ERROR_CODE.FLAG_VERSION_CONFLICT,
    });
  });

  it("rejects a duplicate key in the same environment", async () => {
    const key = nextKey("duplicate");
    await createFlag(key);

    const response = await request("POST", "/flags", managerToken, createBody(key));
    expect(response.status).toBe(409);
    expect(await problem(response)).toMatchObject({
      code: PLATFORM_ERROR_CODE.FLAG_EXISTS,
    });
  });

  it("scopes an update to the requested environment", async () => {
    const key = nextKey("scoped");
    await createFlag(key);

    const response = await request("PATCH", `/flags/${key}?environment=staging`, managerToken, {
      expectedVersion: 1,
      isEnabled: true,
    });
    expect(response.status).toBe(404);
    expect(await problem(response)).toMatchObject({
      code: PLATFORM_ERROR_CODE.FLAG_NOT_FOUND,
    });
  });

  it("denies an operator without the flags capability", async () => {
    const response = await request("GET", "/flags", readerToken);
    expect(response.status).toBe(403);
    expect(await problem(response)).toMatchObject({
      code: PLATFORM_ERROR_CODE.CAPABILITY_DENIED,
      type: "/errors/capability-denied",
    });
  });

  it.skipIf(tenantUrl === undefined)(
    "denies the tenant identity on the flag tables",
    async () => {
      if (tenantUrl === undefined) {
        throw new Error("TENANT_DATABASE_URL is required for this test");
      }
      const tenantPrisma = createPlatformPrismaClient({ databaseUrl: tenantUrl });
      await expect(tenantPrisma.featureFlag.findMany()).rejects.toThrow();
      await tenantPrisma.$disconnect();
    }
  );
});
