import type { Prisma, QuotaLimit } from "@prisma/client";
import type { QuotaCheckResult } from "@/server/db/redis";

// Count accepted writes, independent of client-supplied event timestamps.
// The caller holds the organization's row lock through insertion.
export async function checkQuota(
  tx: Prisma.TransactionClient,
  limit: QuotaLimit,
  quantity: Prisma.Decimal,
  now: Date,
): Promise<QuotaCheckResult> {
  const start =
    limit.limitType === "MONTHLY"
      ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
      : limit.limitType === "ROLLING_30D"
        ? new Date(now.getTime() - 30 * 86400000)
        : limit.resetAt;
  const usage = await tx.usageEvent.aggregate({
    where: {
      tenantId: limit.tenantId,
      eventType: limit.eventType,
      createdAt: { gte: start },
    },
    _sum: { quantity: true },
  });
  const projected = quantity.plus(usage._sum.quantity ?? 0);
  const ceiling =
    limit.enforcementMode === "SOFT"
      ? limit.limitValue.plus(limit.overageAllowed ?? 0)
      : limit.limitValue;
  const grace = limit.gracePeriodEnd !== null && now < limit.gracePeriodEnd;
  return {
    allowed:
      grace || limit.enforcementMode === "DISABLED" || projected.lte(ceiling),
    current: usage._sum.quantity?.toNumber() ?? 0,
    limit: limit.limitValue.toNumber(),
    softLimit: limit.softLimitValue?.toNumber(),
    warning:
      limit.softLimitValue !== null && projected.gt(limit.softLimitValue),
    enforcementMode: limit.enforcementMode,
    resetAt: limit.resetAt,
    gracePeriodEnd: limit.gracePeriodEnd ?? undefined,
  };
}

/**
 * Build quota error response with reset time information
 */
export function buildQuotaErrorResponse(result: QuotaCheckResult) {
  return {
    error: "Quota exceeded",
    code: "QUOTA_EXCEEDED",
    details: {
      current: result.current,
      limit: result.limit,
      softLimit: result.softLimit,
      enforcementMode: result.enforcementMode,
      resetAt: result.resetAt?.toISOString(),
      gracePeriodEnd: result.gracePeriodEnd?.toISOString(),
    },
  };
}
