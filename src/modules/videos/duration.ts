// ISO BMFF integers are big-endian. Read metadata only, skipping media payloads.
type ReadRange = (start: number, end: number) => Promise<Uint8Array>;
class InvalidMovie extends Error {}
function check(valid: unknown): asserts valid {
  if (!valid) throw new InvalidMovie();
}
function header(b: Buffer, available: number) {
  check(b.length >= 8);
  const n = b.readUInt32BE(0);
  const length = n === 1 ? Number(b.readBigUInt64BE(8)) : n || available;
  const prefix = n === 1 ? 16 : 8;
  check(length >= prefix && length <= available);
  return { type: b.toString("latin1", 4, 8), length, prefix };
}
function* children(b: Buffer, type: string) {
  let i = 0;
  while (i < b.length) {
    const box = header(b.subarray(i), b.length - i);
    if (box.type === type) yield b.subarray(i + box.prefix, i + box.length);
    i += box.length;
  }
}
function child(b: Buffer, type: string): Buffer {
  const item = children(b, type).next().value;
  check(item);
  return item;
}
function timeOffset(b: Buffer) {
  check(b[0] === 0 || b[0] === 1);
  return b[0] === 1 ? 20 : 12;
}
function videoTrack(movie: Buffer) {
  for (const track of children(movie, "trak")) {
    const media = child(track, "mdia");
    if (child(media, "hdlr").toString("latin1", 8, 12) !== "vide") continue;
    const tk = child(track, "tkhd"),
      md = child(media, "mdhd");
    const id = tk.readUInt32BE(timeOffset(tk)),
      scale = md.readUInt32BE(timeOffset(md));
    check(scale && id);
    for (const ext of children(movie, "mvex")) {
      for (const defaults of children(ext, "trex")) {
        if (defaults.readUInt32BE(4) === id)
          return { id, scale, ticks: defaults.readUInt32BE(12) };
      }
    }
    return { id, scale, ticks: 0 };
  }
  throw new InvalidMovie();
}
// Fragment durations may be per sample, per fragment (tfhd), or per track (trex).
function runTicks(run: Buffer, fallback: number) {
  const flags = run.readUInt32BE(0),
    count = run.readUInt32BE(4);
  const start = 8 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
  const stride =
    [256, 512, 1024, 2048].filter((mask) => flags & mask).length * 4;
  check(start + count * stride <= run.length);
  if (!(flags & 256)) return count * fallback;
  let sum = 0;
  for (let j = 0; j < count; j++) sum += run.readUInt32BE(start + j * stride);
  return sum;
}
function fragmentEnd(
  fragment: Buffer,
  track: ReturnType<typeof videoTrack>,
  previous: number,
) {
  let end = previous;
  for (const traf of children(fragment, "traf")) {
    const tf = child(traf, "tfhd");
    if (tf.readUInt32BE(4) !== track.id) continue;
    const flags = tf.readUInt32BE(0);
    const fallback =
      flags & 8
        ? tf.readUInt32BE(8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0))
        : track.ticks;
    const base = children(traf, "tfdt").next().value;
    const cursor = base
      ? base[0] === 1
        ? Number(base.readBigUInt64BE(4))
        : base.readUInt32BE(4)
      : end;
    let total = 0;
    for (const run of children(traf, "trun")) total += runTicks(run, fallback);
    check(total > 0);
    end = Math.max(end, cursor + total);
  }
  return end;
}
function headerDuration(mv: Buffer) {
  const pos = timeOffset(mv);
  const scale = mv.readUInt32BE(pos);
  check(scale);
  const ticks =
    mv[0] === 1
      ? Number(mv.readBigUInt64BE(pos + 4))
      : mv.readUInt32BE(pos + 4);
  const seconds = Math.ceil(ticks / scale);
  check(seconds <= 14400);
  return seconds;
}
export async function movieDuration(size: number, read: ReadRange) {
  let offset = 0,
    end = 0,
    metadata = 0,
    needsMedia = false;
  let track: ReturnType<typeof videoTrack> | undefined;
  try {
    // Bound both storage requests and memory even for malformed box tables.
    for (let boxes = 0; offset < size; boxes++) {
      check(boxes < 512 && size - offset >= 8);
      const bytes = Buffer.from(
        await read(offset, Math.min(offset + 63, size - 1)),
      );
      const { type, length, prefix } = header(bytes, size - offset);
      check(offset !== 0 || type === "ftyp");
      if (type === "moov" || type === "moof") {
        // Normal MP4s start moov with mvhd. Avoid loading a large sample index.
        if (type === "moov" && !track && length > bytes.length) {
          const first = header(bytes.subarray(prefix), length - prefix);
          if (first.type === "mvhd") {
            const seconds = headerDuration(
              bytes.subarray(prefix + first.prefix, prefix + first.length),
            );
            if (seconds) return seconds;
          }
        }
        metadata += length;
        check(metadata <= 16 * 1024 * 1024);
        const body =
          length <= bytes.length
            ? bytes.subarray(prefix, length)
            : Buffer.from(await read(offset + prefix, offset + length - 1));
        check(body.length === length - prefix);
        if (type === "moov") {
          check(!track);
          const seconds = headerDuration(child(body, "mvhd"));
          if (seconds) return seconds;
          track = videoTrack(body);
        } else {
          check(track && !needsMedia);
          const next = fragmentEnd(body, track, end);
          needsMedia = next > end;
          end = next;
          check(end <= 14400 * track.scale);
        }
      }
      if (type === "mdat" && length > prefix) needsMedia = false;
      offset += length;
    }
    return track && end > 0 && !needsMedia
      ? Math.ceil(end / track.scale)
      : null;
  } catch (error) {
    if (error instanceof InvalidMovie || error instanceof RangeError)
      return null;
    throw error; // Storage outages must stay retryable.
  }
}
