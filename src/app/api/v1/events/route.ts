import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/server/db/prisma";
import { validateApiKey, hasPermission } from "@/server/services/apiKeys";
import { checkQuota, buildQuotaErrorResponse } from "@/server/services/quota";
import {
  checkRateLimit,
  withRedisFallback,
  incrementRollingCounter,
} from "@/server/db/redis";

const eventSchema = z.object({
  event_type: z.string().min(1).max(100),
  tenant_id: z.string().min(1).max(100),
  quantity: z.number().positive().default(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.string().datetime().optional(),
  idempotency_key: z.string().min(1).max(255).optional(),
});

const batchEventSchema = z.object({
  events: z.array(eventSchema).min(1).max(1000),
});

type ParsedEvent = z.infer<typeof eventSchema>;

interface ProcessedEvent {
  id: string;
  tenant_id: string;
  event_type: string;
  idempotency_key?: string;
  deduplicated?: boolean;
}

interface QuotaViolation {
  tenant_id: string;
  event_type: string;
  error: ReturnType<typeof buildQuotaErrorResponse>;
}

// The organization owns the idempotency namespace. Lock it before checking
// existing events so every writer sees the previous committed batch.
async function ingest(
  tx: Prisma.TransactionClient,
  organizationId: string,
  events: ParsedEvent[],
  keys: Set<string>,
) {
  await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${organizationId} FOR UPDATE`;
  const prior = keys.size
    ? await tx.usageEvent.findMany({
        where: { organizationId, idempotencyKey: { in: [...keys] } },
        select: { id: true, idempotencyKey: true },
      })
    : [];
  const existing = new Map(prior.map((row) => [row.idempotencyKey, row.id]));
  const pending = events.filter(
    (e) => !e.idempotency_key || !existing.has(e.idempotency_key),
  );
  const names = [...new Set(pending.map((e) => e.tenant_id))];
  const tenants = await tx.tenant.findMany({
    where: { organizationId, externalId: { in: names } },
    select: { id: true, externalId: true },
  });
  const ids = new Map(tenants.map((t) => [t.externalId, t.id]));
  const totals = new Map<
    string,
    { tenantId: string; event: ParsedEvent; quantity: Prisma.Decimal }
  >();
  for (const event of pending) {
    const tenantId = ids.get(event.tenant_id);
    if (!tenantId) continue; // New tenants have no configured limits.
    const key = JSON.stringify([tenantId, event.event_type]);
    const quantity = (totals.get(key)?.quantity ?? new Prisma.Decimal(0)).plus(
      event.quantity,
    );
    totals.set(key, { tenantId, event, quantity });
  }

  const violations: QuotaViolation[] = [];
  const now = new Date();
  const limits = totals.size
    ? await tx.quotaLimit.findMany({
        where: {
          tenantId: { in: [...ids.values()] },
          enforcementMode: { not: "DISABLED" },
        },
      })
    : [];
  for (const limit of limits) {
    const group = totals.get(JSON.stringify([limit.tenantId, limit.eventType]));
    if (!group) continue;
    const result = await checkQuota(tx, limit, group.quantity, now);
    if (!result.allowed) {
      violations.push({
        tenant_id: group.event.tenant_id,
        event_type: group.event.event_type,
        error: buildQuotaErrorResponse(result),
      });
    }
  }
  if (violations.length) return { violations } as const;

  const missing = names.filter((name) => !ids.has(name));
  if (missing.length) {
    await tx.tenant.createMany({
      data: missing.map((externalId) => ({
        organizationId,
        externalId,
        name: externalId,
      })),
      skipDuplicates: true,
    });
    const created = await tx.tenant.findMany({
      where: { organizationId, externalId: { in: missing } },
      select: { id: true, externalId: true },
    });
    for (const tenant of created) ids.set(tenant.externalId, tenant.id);
  }

  const inserts: Prisma.UsageEventCreateManyInput[] = [];
  const processed: ProcessedEvent[] = events.map((event) => {
    const priorId = event.idempotency_key
      ? existing.get(event.idempotency_key)
      : undefined;
    const id = priorId ?? randomUUID();
    if (!priorId) {
      inserts.push({
        id,
        organizationId,
        tenantId: ids.get(event.tenant_id)!,
        eventType: event.event_type,
        quantity: event.quantity,
        idempotencyKey: event.idempotency_key,
        metadata: (event.metadata ?? {}) as Prisma.InputJsonObject,
        timestamp: event.timestamp ? new Date(event.timestamp) : now,
        createdAt: now,
      });
    }
    return {
      id,
      tenant_id: event.tenant_id,
      event_type: event.event_type,
      idempotency_key: event.idempotency_key,
      deduplicated: Boolean(priorId),
    };
  });
  if (inserts.length) await tx.usageEvent.createMany({ data: inserts });
  return { processed, pending, ids } as const;
}

function trackCommittedEvent(event: ParsedEvent, tenantId: string) {
  // Update rolling counters (fire and forget)
  const now = event.timestamp ? new Date(event.timestamp) : new Date();
  const hourBucket = now.toISOString().slice(0, 13);
  const dayBucket = now.toISOString().slice(0, 10);

  withRedisFallback(
    async () => {
      await Promise.all([
        incrementRollingCounter(
          tenantId,
          event.event_type,
          event.quantity,
          "1h",
          hourBucket,
        ),
        incrementRollingCounter(
          tenantId,
          event.event_type,
          event.quantity,
          "24h",
          dayBucket,
        ),
      ]);
      return null;
    },
    async () => null,
  ).catch(() => {});
}

export async function POST(req: NextRequest) {
  try {
    // Validate API key
    const authHeader = req.headers.get("authorization");
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return NextResponse.json(
        { error: "Missing or invalid Authorization header" },
        { status: 401 },
      );
    }

    const apiKey = authHeader.substring(7);
    const keyValidation = await validateApiKey(apiKey);

    if (!keyValidation.valid) {
      return NextResponse.json(
        { error: keyValidation.reason },
        { status: 401 },
      );
    }

    if (!hasPermission(keyValidation, "events:write")) {
      return NextResponse.json(
        { error: "Insufficient permissions. Required: events:write" },
        { status: 403 },
      );
    }

    const organizationId = keyValidation.organizationId;

    // Check rate limits
    const rateLimit = await prisma.rateLimit.findFirst({
      where: { organizationId },
    });

    if (rateLimit) {
      const rateLimitResult = await withRedisFallback(
        () =>
          checkRateLimit(organizationId, {
            perSecond: rateLimit.requestsPerSecond ?? undefined,
            perMinute: rateLimit.requestsPerMinute ?? undefined,
            perHour: rateLimit.requestsPerHour ?? undefined,
          }),
        async () => ({
          allowed: true,
          remaining: Infinity,
          limit: Infinity,
          resetAt: new Date(),
          retryAfter: undefined as number | undefined,
        }),
      );

      if (!rateLimitResult.allowed) {
        return NextResponse.json(
          {
            error: "Rate limit exceeded",
            code: "RATE_LIMIT_EXCEEDED",
            details: {
              limit: rateLimitResult.limit,
              remaining: rateLimitResult.remaining,
              resetAt: rateLimitResult.resetAt.toISOString(),
              retryAfter: rateLimitResult.retryAfter,
            },
          },
          {
            status: 429,
            headers: {
              "Retry-After": String(rateLimitResult.retryAfter || 1),
              "X-RateLimit-Limit": String(rateLimitResult.limit),
              "X-RateLimit-Remaining": String(rateLimitResult.remaining),
              "X-RateLimit-Reset": rateLimitResult.resetAt.toISOString(),
            },
          },
        );
      }
    }

    // Parse request body
    const body = await req.json().catch(() => null);

    // Determine if batch or single event
    const isBatch = Array.isArray(body?.events);
    let events: ParsedEvent[];

    if (isBatch) {
      const parsed = batchEventSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: "Invalid request body", details: parsed.error.errors },
          { status: 400 },
        );
      }
      events = parsed.data.events;
    } else {
      const parsed = eventSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: "Invalid request body", details: parsed.error.errors },
          { status: 400 },
        );
      }
      events = [parsed.data];
    }

    const keys = new Set<string>();
    for (const { idempotency_key: key } of events) {
      if (!key) continue;
      if (keys.has(key)) {
        return NextResponse.json(
          { error: "Each event in a batch needs a distinct idempotency key" },
          { status: 400 },
        );
      }
      keys.add(key);
    }

    const result = await prisma.$transaction(
      (tx) => ingest(tx, organizationId, events, keys),
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
    if (result.violations) {
      return NextResponse.json(
        {
          error: "Quota exceeded for one or more events",
          code: "QUOTA_EXCEEDED",
          violations: result.violations,
        },
        { status: 403 },
      );
    }
    for (const event of result.pending) {
      trackCommittedEvent(event, result.ids.get(event.tenant_id)!);
    }
    const processedEvents = result.processed;

    // Build response
    const newCount = processedEvents.filter((e) => !e.deduplicated).length;
    const duplicateCount = processedEvents.filter((e) => e.deduplicated).length;

    if (isBatch) {
      return NextResponse.json({
        success: true,
        count: processedEvents.length,
        new_events: newCount,
        deduplicated: duplicateCount,
        event_ids: processedEvents.map((e) => e.id),
        events: processedEvents,
      });
    } else {
      const result = processedEvents[0];
      return NextResponse.json({
        success: true,
        event_id: result.id,
        deduplicated: result.deduplicated || false,
      });
    }
  } catch (error) {
    console.error("Error processing event:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}

export async function GET(req: NextRequest) {
  try {
    // Validate API key
    const authHeader = req.headers.get("authorization");
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return NextResponse.json(
        { error: "Missing or invalid Authorization header" },
        { status: 401 },
      );
    }

    const apiKey = authHeader.substring(7);
    const keyValidation = await validateApiKey(apiKey);

    if (!keyValidation.valid) {
      return NextResponse.json(
        { error: keyValidation.reason },
        { status: 401 },
      );
    }

    if (!hasPermission(keyValidation, "usage:read")) {
      return NextResponse.json(
        { error: "Insufficient permissions. Required: usage:read" },
        { status: 403 },
      );
    }

    // Parse query params
    const { searchParams } = new URL(req.url);
    const tenantId = searchParams.get("tenant_id");
    const eventType = searchParams.get("event_type");
    const startDate = searchParams.get("start_date");
    const endDate = searchParams.get("end_date");
    const limit = Number(searchParams.get("limit") ?? "100");
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      return NextResponse.json(
        { error: "limit must be an integer from 1 to 1000" },
        { status: 400 },
      );
    }
    if (
      (startDate !== null && !Number.isFinite(Date.parse(startDate))) ||
      (endDate !== null && !Number.isFinite(Date.parse(endDate))) ||
      (startDate && endDate && Date.parse(startDate) > Date.parse(endDate))
    ) {
      return NextResponse.json(
        { error: "Invalid date range" },
        { status: 400 },
      );
    }

    // Build where clause
    const where: Record<string, unknown> = {
      organizationId: keyValidation.organizationId,
    };

    if (tenantId) {
      const tenant = await prisma.tenant.findFirst({
        where: {
          organizationId: keyValidation.organizationId,
          externalId: tenantId,
        },
      });
      if (tenant) {
        where.tenantId = tenant.id;
      } else {
        return NextResponse.json({ events: [], total: 0 });
      }
    }

    if (eventType) {
      where.eventType = eventType;
    }

    if (startDate || endDate) {
      where.timestamp = {};
      if (startDate) {
        (where.timestamp as Record<string, Date>).gte = new Date(startDate);
      }
      if (endDate) {
        (where.timestamp as Record<string, Date>).lte = new Date(endDate);
      }
    }

    const [events, total] = await Promise.all([
      prisma.usageEvent.findMany({
        where,
        include: { tenant: { select: { externalId: true } } },
        orderBy: { timestamp: "desc" },
        take: limit,
      }),
      prisma.usageEvent.count({ where }),
    ]);

    return NextResponse.json({
      events: events.map((e: (typeof events)[number]) => ({
        id: e.id,
        tenant_id: e.tenant.externalId,
        event_type: e.eventType,
        quantity: Number(e.quantity),
        metadata: e.metadata,
        timestamp: e.timestamp.toISOString(),
        idempotency_key: e.idempotencyKey,
      })),
      total,
      limit,
    });
  } catch (error) {
    console.error("Error fetching events:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
