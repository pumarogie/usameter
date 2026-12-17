import { usageRouter } from "../src/server/trpc/routers/usage";
import { NextRequest } from "next/server";
import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { prisma } from "../src/server/db/prisma";
import { getRedisClient } from "../src/server/db/redis";
import { POST } from "../src/app/api/v1/events/route";

async function check() {
  for (const url of [process.env.DATABASE_URL, process.env.REDIS_URL]) {
    assert.ok(
      url && new URL(url).hostname === "127.0.0.1",
      "Use disposable local services",
    );
  }
  assert.equal(
    await prisma.organization.count(),
    0,
    "Use an empty test database",
  );
  const org = await prisma.organization.create({
    data: { name: "Test", slug: randomUUID() },
  });
  const key = "usa_" + randomUUID();
  await prisma.apiKey.create({
    data: {
      organizationId: org.id,
      name: "test",
      createdBy: "fixture",
      keyHash: createHash("sha256").update(key).digest("hex"),
      keyPrefix: key.slice(0, 12),
      permissions: ["events:write"],
    },
  });
  const t = await prisma.tenant.create({
    data: { organizationId: org.id, externalId: "sample", name: "Sample" },
  });
  for (const eventType of ["a", "b", "parallel"]) {
    await prisma.quotaLimit.create({
      data: {
        tenantId: t.id,
        eventType,
        limitType: "MONTHLY",
        resetAt: new Date(0),
        limitValue: 1,
        enforcementMode: "HARD",
      },
    });
  }
  const event = (event_type: string, quantity = 1) => ({
    event_type,
    tenant_id: "sample",
    quantity,
  });
  const send = async (body: unknown) =>
    (
      await POST(
        new NextRequest("http://localhost/api/v1/events", {
          method: "POST",
          headers: {
            authorization: "Bearer " + key,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      )
    ).status;
  await getRedisClient().ping();
  const rejected = await send({ events: [event("a"), event("b", 2)] });
  const persisted = await prisma.usageEvent.count();
  const retry = await send(event("a"));
  const concurrent = await Promise.all(
    Array.from({ length: 8 }, () => send(event("parallel"))),
  );
  console.log({ rejected, persisted, retry, concurrent });
  assert.equal(rejected, 403);
  assert.equal(persisted, 0);
  assert.equal(retry, 200);
  const caller = usageRouter.createCaller({
    tenantId: t.id,
    organizationId: org.id,
  });
  const status = await caller.checkQuota({ eventType: "a" });
  assert.equal(status.current, 1);
  assert.equal(status.allowed, false);
  await assert.rejects(
    caller.recordEvent({ eventType: "a" }),
    /Quota exceeded/,
  );
  await prisma.quotaLimit.create({
    data: {
      tenantId: t.id,
      eventType: "cross",
      limitType: "MONTHLY",
      resetAt: new Date(0),
      limitValue: 1,
      enforcementMode: "HARD",
    },
  });
  await caller.recordEvent({ eventType: "cross" });
  assert.equal(await send(event("cross")), 403);
  console.log("REST and tRPC enforce the same quota");
  assert.equal(concurrent.filter((x) => x === 200).length, 1);
  assert.equal(
    await prisma.usageEvent.count({ where: { eventType: "parallel" } }),
    1,
  );
  const same = { ...event("b"), idempotency_key: "same-key" };
  const responses = await Promise.all(
    Array.from({ length: 8 }, () => send(same)),
  );
  assert.ok(responses.every((code) => code === 200));
  assert.equal(await prisma.usageEvent.count({ where: { eventType: "b" } }), 1);
  assert.equal(await send({ events: [event("free"), same] }), 200);
  assert.equal(
    await prisma.usageEvent.count({ where: { eventType: "free" } }),
    1,
  );
  await prisma.quotaLimit.create({
    data: {
      tenantId: t.id,
      eventType: "decimal",
      limitType: "MONTHLY",
      resetAt: new Date(0),
      limitValue: 0.3,
      enforcementMode: "HARD",
    },
  });
  assert.equal(
    await send({ events: [event("decimal", 0.1), event("decimal", 0.2)] }),
    200,
  );
  assert.equal(await send(event("decimal", 0.01)), 403);
  console.log(
    "Retry, concurrent writes, duplicate keys and decimal boundary passed",
  );
}
check()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    getRedisClient().disconnect();
    await prisma.$disconnect();
  });
