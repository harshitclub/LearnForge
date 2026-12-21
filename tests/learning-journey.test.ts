import { workspace } from "./workspace.js";
import { it, expect } from "vitest";
import { withSuperAdminBypassTx as run } from "../src/infra/prisma.js";
const {
  org,
  second,
  videoId,
  next,
  student,
  admin,
  outsider,
  platform,
  courseId,
  id,
  userId,
  call,
} = workspace();

it("requires the owning client admin and a current license for catalog approval", async () => {
  const path = "learn/catalog/" + courseId;
  expect(
    (await call(second, path, "POST", { bookmarked: true })).statusCode,
  ).toBe(200);
  expect(
    (await call(second, "learn/catalog?saved=true")).json().items,
  ).toHaveLength(1);
  const request = await call(second, path, "POST", { request: true });
  const review = "catalog/requests/" + request.json().id;
  const decide = (actor: typeof admin) =>
    call(actor, review, "PATCH", { approve: true });
  expect((await decide(platform)).statusCode).toBe(403);
  expect((await decide(second)).statusCode).toBe(403);
  expect((await decide(outsider)).statusCode).toBe(404);
  expect(
    await run((tx) =>
      tx.courseEnrollment.count({ where: { userId: second.data.id } }),
    ),
  ).toBe(0);
  await run((tx) =>
    tx.organizationCourseAccess.deleteMany({
      where: { organizationId: org, courseId },
    }),
  );
  expect((await decide(admin)).statusCode).toBe(404);
  await run((tx) =>
    tx.organizationCourseAccess.create({
      data: { organizationId: org, courseId },
    }),
  );
  expect((await decide(admin)).statusCode).toBe(200);
  expect((await decide(admin)).statusCode).toBe(404);
});
it("limits lesson notes to their author and feedback to graduates", async () => {
  const entry = {
    courseId,
    videoId,
    note: "Personal thoughts",
    bookmarked: true,
  };
  expect((await call(student, "learn/journal", "POST", entry)).statusCode).toBe(
    200,
  );
  expect((await call(student, "learn/journal")).body).toContain(entry.note);
  expect((await call(second, "learn/journal")).json()).toEqual([]);
  expect((await call(admin, "learn/journal")).statusCode).toBe(403);
  expect(
    (
      await call(student, "learn/feedback/" + courseId, "POST", {
        rating: 4,
        review: "Good",
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await call(student, "learn/journal", "POST", {
        ...entry,
        note: "",
        bookmarked: false,
      })
    ).statusCode,
  ).toBe(200);
  expect((await call(student, "learn/journal")).json()).toEqual([]);
});
it("checks path membership and preceding completions before creating an enrollment", async () => {
  const created = await call(admin, "paths", "POST", {
    title: "Basics",
    courses: [courseId, next],
    users: [userId],
    dueAt: null,
  });
  expect(created.statusCode).toBe(200);
  const start = (actor: typeof admin) =>
    call(actor, "paths/" + created.json().id + "/start", "POST", {
      courseId: next,
    });
  expect((await start(second)).statusCode).toBe(404);
  expect((await start(student)).statusCode).toBe(409);
  await run((tx) =>
    tx.courseEnrollment.update({
      where: { id },
      data: { status: "COMPLETED" },
    }),
  );
  expect((await start(student)).statusCode).toBe(200);
  expect(
    (await call(student, "paths")).json()[0].members[0].steps[1].state,
  ).toBe("ACTIVE");
  expect(
    (
      await call(student, "learn/feedback/" + courseId, "POST", {
        rating: 5,
        review: "Excellent",
      })
    ).statusCode,
  ).toBe(200);
  expect((await call(admin, "course-feedback")).body).toContain("Excellent");
  expect((await call(outsider, "course-feedback")).json()).toEqual([]);
});
it("serializes the last seat, limits rosters, cancels a single occurrence and records attendance", async () => {
  const create = await call(admin, "calendar", "POST", {
    title: "Training",
    location: "Room 1",
    local: "2099-05-01T12:00",
    zone: "Asia/Kolkata",
    repeat: 4,
    capacity: 1,
  });
  expect(create.statusCode).toBe(200);
  const list = (await call(student, "calendar")).json();
  expect(list).toHaveLength(4);
  const action = (
    actor: typeof admin,
    index: number,
    action: string,
    extra = {},
  ) => call(actor, "calendar/" + list[index].id, "PATCH", { action, ...extra });
  const race = await Promise.all([
    action(student, 0, "register"),
    action(second, 0, "register"),
  ]);
  expect(race.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  const [winner, otherUser] =
    race[0].statusCode === 200 ? [student, second] : [second, student];
  expect((await call(otherUser, "calendar")).json()[0].people).toHaveLength(0);
  expect((await action(winner, 0, "withdraw")).statusCode).toBe(200);
  expect((await action(otherUser, 0, "register")).statusCode).toBe(200);
  expect((await action(outsider, 0, "cancel")).statusCode).toBe(404);
  expect((await action(admin, 0, "cancel")).statusCode).toBe(200);
  expect((await action(student, 0, "register")).statusCode).toBe(409);
  expect((await action(student, 1, "register")).statusCode).toBe(200);
  const mark = () => action(admin, 1, "attendance", { userId, attended: true });
  expect((await mark()).statusCode).toBe(409);
  await run((tx) =>
    tx.trainingSession.update({
      where: { id: list[1].id },
      data: { startsAt: new Date(Date.now() - 5000) },
    }),
  );
  expect((await mark()).statusCode).toBe(200);
  expect((await call(student, "calendar")).json()[0].people[0].attended).toBe(
    true,
  );
});
