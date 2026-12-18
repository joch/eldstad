// MP4 and QuickTime can also contain only audio. Walk box boundaries to
// find a video handler, including when the movie metadata follows the data.
function hasVideoHandler(bytes: Buffer, start: number, end: number, depth = 0): boolean {
  const path = ["moov", "trak", "mdia", "hdlr"];
  while (start + 8 <= end) {
    let size = bytes.readUInt32BE(start);
    const type = bytes.toString("latin1", start + 4, start + 8);
    const header = size === 1 ? 16 : 8;
    if (header === 16) {
      if (start + header > end || bytes.readUInt32BE(start + 8) !== 0) return false;
      size = bytes.readUInt32BE(start + 12);
    } else if (!size) size = end - start;
    if (size < header || start + size > end) return false;
    if (type === path[depth]) {
      const body = start + header;
      if (type === "hdlr") {
        if (size >= header + 12 && bytes.toString("latin1", body + 8, body + 12) === "vide") return true;
      } else if (hasVideoHandler(bytes, body, start + size, depth + 1)) return true;
    }
    start += size;
  }
  return false;
}

const webmDocType = Buffer.from("4282847765626d", "hex");
const videoTrack = Buffer.from("838101", "hex");

export function attachmentVideoType(bytes: Buffer) {
  if (bytes.length < 16) return;
  if (bytes.readUInt32BE(0) === 0x1a45dfa3) {
    // EBML DocType "webm" and TrackType 1 (video).
    if (bytes.subarray(0, 256).includes(webmDocType) && bytes.subarray(0, 65536).includes(videoTrack)) return "video/webm";
    return;
  }
  if (bytes.toString("latin1", 4, 8) !== "ftyp" || bytes.readUInt32BE(0) < 16) return;
  const brand = bytes.toString("latin1", 8, 12);
  if (!/^(?:qt  |isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV|dash|av01)$/.test(brand)) return;
  if (hasVideoHandler(bytes, 0, bytes.length)) return brand === "qt  " ? "video/quicktime" : "video/mp4";
}
