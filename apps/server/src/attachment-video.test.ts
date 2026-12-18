import assert from "node:assert/strict";
import { test } from "node:test";
import { attachmentVideoType } from "./attachment-video.js";

function box(type: string, payload: Buffer) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length + 8);
  header.write(type, 4);
  return Buffer.concat([header, payload]);
}

test("MP4 and QuickTime previews require a video track inside movie metadata", () => {
  const track = (kind: string) => box("trak", box("mdia", box("hdlr", Buffer.from("12345678" + kind))));
  const audio = track("soun");
  const video = track("vide");
  const data = box("mdat", video);
  for (const [brand, type] of [["isom", "video/mp4"], ["mp42", "video/mp4"], ["qt  ", "video/quicktime"]]) {
    const header = box("ftyp", Buffer.from(brand + "0000"));
    const movie = Buffer.concat([header, data, box("moov", Buffer.concat([audio, video]))]);
    assert.equal(attachmentVideoType(movie), type);
    assert.equal(attachmentVideoType(movie.subarray(0, -1)), undefined);
    assert.equal(attachmentVideoType(Buffer.concat([header, data, box("moov", audio)])), undefined);
  }
});
