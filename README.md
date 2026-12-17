# Usameter

A usage metering project for SaaS applications. Submit events for a tenant, track consumption against quotas and explore how usage feeds into invoices.

The ingestion API accepts a single event or a batch of up to 1,000. Reuse an event’s idempotency key on retry. Duplicate keys within one batch return HTTP 400 before any events are written. Validate concurrent retries, quota enforcement and invoice reconciliation in a test environment before relying on the totals for billing.

## Quota accounting

The events endpoint serializes writes for each organization in PostgreSQL. It checks prior keys and limits before inserting the batch in one transaction. Redis checks request rates before admission and updates rolling counters after commit. The organization lock trades write throughput within a single organization for consistent decisions.

Quotas count acceptance time (`createdAt`). Monthly limits start at midnight UTC on the first day of the month. Rolling limits use the previous 30 days. Custom limits count from `resetAt`. Event timestamps remain available for reporting.

## Example integration

After generating an image, record one unit of usage from your server. Use the same request ID for retries of that operation.

```typescript
async function recordImage(tenantId: string, requestId: string) {
  const response = await fetch(new URL('/api/v1/events', process.env.USAMETER_URL!), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.USAMETER_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      event_type: 'image_generated',
      tenant_id: tenantId,
      quantity: 1,
      idempotency_key: requestId,
    }),
  });
  if (!response.ok) throw new Error(`Usage request failed (${response.status})`);
  return response.json();
}
```

Set `USAMETER_URL` and `USAMETER_API_KEY` in the calling application. Keep the token on the server.

## Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│                         Event Ingestion                          │
│                                                                  │
│  POST /api/v1/events                                             │
│  ├─ API Key Validation (SHA256)                                  │
│  ├─ Rate Limit Check (Redis sliding window)                      │
│  ├─ Idempotency Check (PostgreSQL)                              │
│  ├─ Quota Enforcement (soft/hard limits)                         │
│  └─ Event Persistence (PostgreSQL)                               │
└──────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌──────────────────────────────────────────────────────────────────┐
│                         Data Layer                               │
│                                                                  │
│  PostgreSQL                 Redis                   Stripe       │
│  ├─ UsageEvent             ├─ Rolling counters     ├─ Customers  │
│  ├─ UsageSnapshot          └─ Rate limits          ├─ Subscriptions│
│  ├─ Invoice                                        └─ Webhooks   │
│  ├─ Tenant                                                       │
│  └─ QuotaLimit                                                   │
└──────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌──────────────────────────────────────────────────────────────────┐
│                      Billing Pipeline                            │
│                                                                  │
│  Daily Snapshots → Tiered Pricing → Invoice Generation           │
│  (Vercel Cron)     (per event type)  (with audit trail)          │
└──────────────────────────────────────────────────────────────────┘
```

## Tech Stack

| Component      | Technology                 |
| -------------- | -------------------------- |
| Framework      | Next.js 16 (App Router)    |
| Database       | PostgreSQL with Prisma ORM |
| Cache          | Redis (ioredis)            |
| Authentication | Clerk                      |
| Payments       | Stripe                     |
| API Layer      | tRPC + REST                |
| Validation     | Zod                        |

## Getting Started

### Prerequisites

- Node.js 22+
- PostgreSQL 14+
- Redis 6+
- Clerk account
- Stripe account

### Installation

```bash
git clone https://github.com/pumarogie/usameter.git
cd usameter

pnpm install

cp env.example .env
# Configure environment variables

pnpm exec prisma generate
# Use a fresh development database
pnpm exec prisma db push

pnpm dev
```

### Environment Configuration

```bash
# Database
DATABASE_URL="postgresql://user:password@localhost:5432/usameter"

# Redis
REDIS_URL="redis://localhost:6379"

# Application
NEXT_PUBLIC_APP_URL="http://localhost:3000"

# Clerk Authentication
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY="pk_test_..."
CLERK_SECRET_KEY="sk_test_..."

# Stripe
STRIPE_SECRET_KEY="sk_test_..."
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY="pk_test_..."
STRIPE_WEBHOOK_SECRET="whsec_..."

# Cron Jobs
CRON_SECRET="<random-secret>"
```

## API Reference

### Authentication

All requests require an API key:

```
Authorization: Bearer usa_<api_key>
```

### POST /api/v1/events

Record usage events.

**Single Event:**

```json
{
  "event_type": "api_request",
  "tenant_id": "tenant_abc123",
  "quantity": 1,
  "idempotency_key": "req_unique_id",
  "metadata": {
    "endpoint": "/users",
    "method": "GET"
  }
}
```

**Batch (up to 1,000 events):**

```json
{
  "events": [
    {
      "event_type": "api_request",
      "tenant_id": "tenant_abc123",
      "quantity": 1,
      "idempotency_key": "req_001"
    }
  ]
}
```

**Single-event response**

```json
{
  "success": true,
  "event_id": "evt_xyz789",
  "deduplicated": false
}
```

### GET /api/v1/events

Query recorded events.

**Parameters:**

- `tenant_id` — Filter by tenant
- `event_type` — Filter by event type
- `start_date` — ISO 8601 datetime
- `end_date` — ISO 8601 datetime
- `limit` — Max 1000, default 100

### Error Responses

An HTTP 403 with `QUOTA_EXCEEDED` includes a `violations` array with the affected tenants and event types.

**Rate Limited (429):**

```json
{
  "error": "Rate limit exceeded",
  "code": "RATE_LIMIT_EXCEEDED",
  "details": {
    "limit": 100,
    "remaining": 0,
    "resetAt": "2024-01-15T10:30:00Z",
    "retryAfter": 30
  }
}
```

## Implementation

See the [Prisma schema](prisma/schema.prisma) for the data model and the [events route](src/app/api/v1/events/route.ts) for validation, quota checks and response formats.
