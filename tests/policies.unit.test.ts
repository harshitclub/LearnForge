import { it, expect } from "vitest";
import { occurrences } from "../src/modules/experience/calendar.js";
it("preserves weekly local start times across DST and rejects missing times", () => {
  expect(
    occurrences("2027-03-07T09:00", "America/New_York", 2).map((x) =>
      x.toISOString(),
    ),
  ).toEqual(["2027-03-07T14:00:00.000Z", "2027-03-14T13:00:00.000Z"]);
  expect(
    occurrences("2027-03-07T09:00", "Asia/Kolkata", 1)[0]!.getUTCHours(),
  ).toBe(3);
  expect(() =>
    occurrences("2027-03-14T02:30", "America/New_York", 1),
  ).toThrow();
});

import { mergeWatchedIntervals } from "../src/modules/progress/intervals.js";
import { heartbeatBodySchema } from "../src/modules/progress/progress.schemas.js";
import { distinctAnswers } from "../src/modules/assessments/assessments.schemas.js";
import { resolveTenantContext } from "../src/shared/plugins/tenant.js";
it("a replay does not increase watch time", () => {
  const watched = mergeWatchedIntervals([[0, 7]], [0, 7]);
  expect(watched).toEqual({ merged: [[0, 7]], uniqueSeconds: 7 });
});
it("a seek leaves an unwatched gap until it is played", () => {
  const played = mergeWatchedIntervals([[6, 10]], [0, 3]);
  expect(played.uniqueSeconds).toBe(7);
  expect(mergeWatchedIntervals(played.merged, [3, 6])).toEqual({
    merged: [[0, 10]],
    uniqueSeconds: 10,
  });
});
it.each([
  { seq: 0 },
  { intervalStart: -1 },
  { playbackRate: 2.1 },
  { positionSecs: -1 },
])("rejects invalid heartbeat %o", (change) => {
  const input = {
    playbackSessionId: "e886a00f-c640-41ba-81c5-8aae377e7c09",
    seq: 1,
    intervalStart: 0,
    intervalEnd: 7,
    positionSecs: 7,
  };
  expect(heartbeatBodySchema.safeParse(input).success).toBe(true);
  expect(heartbeatBodySchema.safeParse({ ...input, ...change }).success).toBe(
    false,
  );
});
it("rejects visually duplicate answer text", () => {
  expect(
    distinctAnswers([{ label: "Café A" }, { label: "Cafe\u0301   A" }]),
  ).toBe(false);
});
it.each(["EMPLOYEE", "CLIENT_ADMIN"] as const)(
  "locks %s to its organization",
  (role) => {
    const actor = { userId: "a", organizationId: "1", role };
    expect(resolveTenantContext(actor)).toBe("1");
    expect(() => resolveTenantContext(actor, "2")).toThrow(
      /Cross-organization/,
    );
  },
);
