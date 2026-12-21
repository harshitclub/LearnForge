import { it, expect } from "vitest";
import { movieDuration } from "../src/modules/videos/duration.js";
function ints(...values: number[]) {
  const buffer = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => buffer.writeUInt32BE(v, i * 4));
  return buffer;
}
function box(type: string, ...parts: Buffer[]) {
  const body = Buffer.concat(parts);
  return Buffer.concat([ints(body.length + 8), Buffer.from(type), body]);
}
const file = box("ftyp", Buffer.from("iso5"), ints(0));
const media = box("mdat", Buffer.alloc(256));
function track(kind: string, id: number) {
  return box(
    "trak",
    box("tkhd", ints(0, 0, 0, id)),
    box(
      "mdia",
      box("mdhd", ints(0, 0, 0, 60000, 0)),
      box("hdlr", ints(0, 0), Buffer.from(kind)),
    ),
  );
}
const metadata = box(
  "moov",
  box("mvhd", ints(0, 0, 0, 1000, 0)),
  track("soun", 2),
  track("vide", 1),
  box("mvex", box("trex", ints(0, 1, 1, 1001))),
);
function fragment(
  base: number,
  run: Buffer,
  tf = ints(0x20038, 1, 1001, 500, 0),
) {
  return box(
    "moof",
    box("traf", box("tfhd", tf), box("tfdt", ints(1 << 24, 0, base)), run),
  );
}
const first = fragment(0, box("trun", ints(0xa05, 2, 0, 0, 200, 0, 300, 0)));
const parse = (...parts: Buffer[]) => {
  const b = Buffer.concat(parts);
  return movieDuration(b.length, async (i, j) => b.subarray(i, j + 1));
};
it("reads ordinary 64-bit movie duration after the media payload", async () => {
  expect(
    await parse(
      file,
      media,
      box("moov", box("mvhd", ints(1 << 24, 0, 0, 0, 0, 1000, 0, 15002))),
    ),
  ).toBe(16);
});
it("uses the video clock and fragment end, not the audio track or zero movie header", async () => {
  const last = fragment(250250, box("trun", ints(0, 147)));
  expect(await parse(file, metadata, first, media, last, media)).toBe(7);
});
it("supports per-sample timings and track defaults", async () => {
  expect(
    await parse(
      file,
      metadata,
      fragment(0, box("trun", ints(256, 2, 30000, 30001))),
      media,
    ),
  ).toBe(2);
  expect(
    await parse(
      file,
      metadata,
      fragment(0, box("trun", ints(0, 60)), ints(0, 1)),
      media,
    ),
  ).toBe(2);
});
it.each([
  ["truncated box", metadata.subarray(0, 50)],
  ["no fragments", metadata],
  ["no media", metadata, first],
  ["too long", metadata, fragment(0, box("trun", ints(0, 1000000))), media],
  [
    "invalid sample count",
    metadata,
    fragment(0, box("trun", ints(256, 50000, 1))),
    media,
  ],
  [
    "audio only",
    box("moov", box("mvhd", ints(0, 0, 0, 1000, 0)), track("soun", 2)),
    first,
    media,
  ],
] as [string, ...Buffer[]][])("rejects %s", async (_, ...parts) => {
  expect(await parse(file, ...parts)).toBeNull();
});
it("keeps storage failures retryable", async () => {
  await expect(
    movieDuration(100, async () => {
      throw Error("storage offline");
    }),
  ).rejects.toThrow("storage offline");
});
