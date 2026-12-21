import autocannon from "autocannon";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { buildApp } from "../dist/app.js";
import { hashPassword, signAccessJwt } from "../dist/infra/crypto.js";
import { getPrisma, closePrisma, withSuperAdminBypassTx as db } from "../dist/infra/prisma.js";
import { getRedisCache, closeRedisCache } from "../dist/infra/redisCache.js";
import { getRedisQueue, closeRedisQueue } from "../dist/infra/redisQueue.js";
import { OutboxDispatcher } from "../dist/shared/outbox/dispatcher.js";
import { flushDirtyProgressBatch } from "../dist/workers/progressFlush.worker.js";

const project = process.argv[2];
assert.match(project, /^lfverify[a-f0-9]{10}$/);
assert.equal(process.env.NODE_ENV, "test");
const app = buildApp();
const dispatcher = new OutboxDispatcher(getPrisma(), project);
const org = randomUUID(),
  course = randomUUID(),
  version = randomUUID(),
  video = randomUUID();
const password = randomUUID();
const users = Array.from({ length: 100 }, (_, i) => ({
  id: randomUUID(),
  email: "test" + i + "@traffic.test",
  session: randomUUID(),
}));
const heartbeat = "/api/v1/learn/progress/heartbeat";
const headers = (u) => ({
  "content-type": "application/json",
  authorization: "Bearer " + signAccessJwt({ sub: u.id, role: "EMPLOYEE", orgId: org, tv: 1 }),
});
const body = (u, seq) => ({
  playbackSessionId: u.session,
  seq,
  intervalStart: seq - 1,
  intervalEnd: seq,
  positionSecs: seq,
});
const beat = async (seq) =>
  (
    await app.inject({
      method: "POST",
      url: heartbeat,
      headers: headers(users[0]),
      payload: body(users[0], seq),
    })
  ).json();
async function seed() {
  const passwordHash = await hashPassword(password);
  await db(async (tx) => {
    await tx.organization.create({
      data: { id: org, slug: project, name: "Traffic test", maxEmployees: 100 },
    });
    await tx.user.createMany({
      data: users.map(({ id, email }) => ({
        id,
        email,
        organizationId: org,
        fullName: "Test learner",
        role: "EMPLOYEE",
        status: "ACTIVE",
        passwordHash,
      })),
    });
    await tx.video.create({
      data: {
        id: video,
        title: "Test video",
        sizeBytes: 100n,
        durationSeconds: 100,
        status: "READY",
        finalObjectKey: "test.mp4",
      },
    });
    await tx.course.create({
      data: {
        id: course,
        title: "Test course",
        description: "Verification only",
        status: "ACTIVE",
        accesses: { create: { organizationId: org } },
        versions: {
          create: {
            id: version,
            versionNumber: 1,
            status: "PUBLISHED",
            videos: { create: { videoId: video, orderIndex: 1 } },
          },
        },
      },
    });
    const rows = users.map((u) => ({
      organizationId: org,
      userId: u.id,
      courseVersionId: version,
    }));
    await tx.courseEnrollment.createMany({
      data: rows.map((r) => ({ ...r, courseId: course, status: "ACTIVE" })),
    });
    await tx.videoProgress.createMany({
      data: rows.map((r) => ({ ...r, videoId: video, sessionGeneration: 1 })),
    });
    await tx.playbackSession.createMany({
      data: rows.map((r, i) => ({
        ...r,
        id: users[i].session,
        videoId: video,
        sessionGeneration: 1,
        lastHeartbeatAt: new Date(Date.now() - 20000),
        expiresAt: new Date(Date.now() + 3600000),
      })),
    });
  });
}
async function outage(name, client, check) {
  const container = project + "-" + name;
  assert.equal(
    execFileSync(
      "docker",
      ["inspect", "-f", '{{index .Config.Labels "com.docker.compose.project"}}', container],
      { encoding: "utf8" },
    ).trim(),
    project,
  );
  if (client.status === "wait") await client.connect();
  await client.ping();
  const onError = () => {};
  client.on("error", onError);
  execFileSync("docker", ["stop", "-t", "2", container]);
  try {
    await pause(300);
    await check();
  } finally {
    execFileSync("docker", ["start", container]);
  }
  for (let i = 0; i < 80 && client.status !== "ready"; i++) await pause(100);
  client.off("error", onError);
  assert.equal(client.status, "ready");
}
async function checkQueue() {
  let dispatch, id;
  await outage("queue", getRedisQueue(), async () => {
    const event = await db((tx) =>
      tx.outboxEvent.create({
        data: {
          organizationId: org,
          eventType: "SEND_VERIFICATION_EMAIL",
          payload: { recipientEmail: users[0].email },
        },
      }),
    );
    id = event.id;
    dispatch = dispatcher.dispatchOnce(1000);
    await pause(300);
    const pending = await db((tx) => tx.outboxEvent.findUniqueOrThrow({ where: { id } }));
    assert.ok(["PROCESSING", "PENDING"].includes(pending.status));
  });
  await dispatch;
  const sent = await db((tx) => tx.outboxEvent.findUniqueOrThrow({ where: { id } }));
  assert.equal(sent.status, "DISPATCHED");
  assert.equal(await getRedisQueue().exists("bull:email-delivery:outbox-" + id), 1);
  console.log("Queue recovery passed");
}
async function measure(url, name, options) {
  const r = await autocannon({ url, connections: 2, timeout: 10, ...options });
  console.log(
    name,
    JSON.stringify({
      responses: r.requests.total,
      errors: r.errors,
      timeouts: r.timeouts,
      non2xx: r.non2xx,
      rps: r.requests.average,
      p50ms: r.latency.p50,
      p99ms: r.latency.p99,
    }),
  );
  assert.equal(r.errors + r.timeouts + r.non2xx, 0);
  assert.equal(r.requests.total, options.amount);
}
try {
  await seed();
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  await measure(url + "/api/v1/auth/login", "Login", {
    amount: 6,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: users[0].email, password }),
  });
  let i = 0;
  await measure(url, "Heartbeat", {
    connections: 10,
    amount: 100,
    overallRate: 25,
    requests: [
      {
        method: "POST",
        path: heartbeat,
        setupRequest(req) {
          const u = users[i++ % users.length];
          return { ...req, headers: headers(u), body: JSON.stringify(body(u, 1)) };
        },
      },
    ],
  });
  await Promise.all([
    flushDirtyProgressBatch(getPrisma(), 200),
    flushDirtyProgressBatch(getPrisma(), 200),
  ]);
  assert.equal(
    await db((tx) =>
      tx.videoProgress.count({ where: { organizationId: org, uniqueWatchedSecs: 1 } }),
    ),
    100,
  );
  await outage("cache", getRedisCache(), async () => {
    assert.equal((await beat(2)).mode, "postgres_fallback");
  });
  await pause(1100);
  const recovered = await beat(3);
  assert.equal(recovered.mode, "redis");
  assert.equal(recovered.uniqueWatchedSecs, 3);
  await flushDirtyProgressBatch(getPrisma(), 200);
  assert.equal(
    await db((tx) =>
      tx.videoProgress.count({ where: { organizationId: org, uniqueWatchedSecs: 3 } }),
    ),
    1,
  );
  console.log("Cache recovery passed");
  await checkQueue();
} finally {
  await app.close();
  await dispatcher.stop();
  await Promise.allSettled([closeRedisQueue(), closeRedisCache(), closePrisma()]);
}
