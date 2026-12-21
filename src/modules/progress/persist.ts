import { completePlaylist } from "../certificates/issue.js";
import type { TxClient } from "../../infra/prisma.js";
import { withTenantTx } from "../../infra/prisma.js";
import { getRedisCache } from "../../infra/redisCache.js";
import { mergeWatchedIntervals, type WatchedInterval } from "./intervals.js";
import { ACK_LUA, DIRTY_PROGRESS_ZSET_KEY } from "./luaScripts.js";

export async function lockProgress(
  tx: TxClient,
  user: string,
  version: string,
  video: string,
) {
  await tx.$queryRaw`SELECT id FROM "VideoProgress" WHERE user_id=${user}::uuid AND course_version_id=${version}::uuid AND video_id=${video}::uuid FOR UPDATE`;
  return tx.videoProgress.findUniqueOrThrow({
    where: {
      userId_courseVersionId_videoId: {
        userId: user,
        courseVersionId: version,
        videoId: video,
      },
    },
  });
}

// Both the timer and synchronous completion use this path. A PostgreSQL fallback
// may have advanced the same session independently while Redis was unavailable.
export async function flushProgress(key: string) {
  const redis = getRedisCache();
  const d = await redis.hgetall(key);
  if (
    !d.organizationId ||
    !d.userId ||
    !d.courseVersionId ||
    !d.videoId ||
    !d.sessionId
  )
    return false;
  const { organizationId, userId, courseVersionId, videoId, sessionId } = d;
  const generation = Number(d.sessionGeneration),
    revision = Number(d.revision);
  const persisted = await withTenantTx(organizationId, async (tx) => {
    const p = await lockProgress(tx, userId, courseVersionId, videoId);
    // The next session merges the previous dirty hash before acknowledging it.
    if (p.sessionGeneration !== generation) return false;
    const session = await tx.playbackSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    if (
      session.userId !== userId ||
      session.courseVersionId !== courseVersionId ||
      session.videoId !== videoId ||
      session.sessionGeneration !== generation
    )
      return false;
    const newer = Number(d.lastSeq) > session.lastSequenceNumber;
    const { merged, uniqueSeconds } = mergeWatchedIntervals([
      ...(p.watchedIntervals as WatchedInterval[]),
      ...JSON.parse(d.intervals || "[]"),
    ]);
    if (
      !newer &&
      uniqueSeconds <= p.uniqueWatchedSecs &&
      revision <= p.revision
    )
      return true;
    const video = await tx.video.findUniqueOrThrow({
      where: { id: videoId },
      select: { durationSeconds: true },
    });
    const complete =
      p.isCompleted ||
      (video.durationSeconds > 0 &&
        uniqueSeconds * 10 >= video.durationSeconds * 9);
    await tx.videoProgress.update({
      where: { id: p.id },
      data: {
        watchedIntervals: merged,
        uniqueWatchedSecs: uniqueSeconds,
        lastPositionSecs:
          newer || (session.lastSequenceNumber === 0 && revision > p.revision)
            ? Number(d.lastPositionSecs)
            : p.lastPositionSecs,
        isCompleted: complete,
        completedAt: p.completedAt ?? (complete ? new Date() : null),
        revision: Math.max(p.revision + 1, revision),
      },
    });
    if (complete && !p.isCompleted) await completePlaylist(tx, p);
    if (newer)
      await tx.playbackSession.update({
        where: { id: sessionId },
        data: {
          lastSequenceNumber: Number(d.lastSeq),
          lastHeartbeatAt: new Date(Number(d.lastMs)),
        },
      });
    return true;
  });
  if (!persisted) return false;
  await redis.eval(
    ACK_LUA,
    2,
    key,
    DIRTY_PROGRESS_ZSET_KEY,
    String(revision),
    String(generation),
  );
  return true;
}
