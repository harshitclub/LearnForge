export type WatchedInterval = [number, number];

export function mergeWatchedIntervals(
  existing: WatchedInterval[],
  addition?: WatchedInterval,
): { merged: WatchedInterval[]; uniqueSeconds: number } {
  const all: WatchedInterval[] = existing
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .map(([s, e]) => [Math.floor(s), Math.floor(e)]);

  if (addition && addition[1] > addition[0]) {
    all.push([Math.floor(addition[0]), Math.floor(addition[1])]);
  }

  if (all.length === 0) {
    return { merged: [], uniqueSeconds: 0 };
  }

  all.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const merged: WatchedInterval[] = [all[0]!];
  for (let i = 1; i < all.length; i++) {
    const [start, end] = all[i]!;
    const last = merged[merged.length - 1]!;
    if (start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }

  const uniqueSeconds = merged.reduce((sum, [s, e]) => sum + (e - s), 0);
  return { merged, uniqueSeconds };
}
