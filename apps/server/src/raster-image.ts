import type { FastifyReply } from "fastify";
import { RequestError } from "./request-error.js";

export const maxRasterImageBytes = 256 * 1024;
export const rawImageContentType = "application/octet-stream";
export type RasterImage = { contentType: string; bytes: Buffer };

const maxRasterImageSide = 1024;
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const jpegFrameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const webpKeyframe = Buffer.from("9d012a", "hex");

function fitsRasterImage(width: number, height: number): boolean {
  return width > 0 && height > 0 && width <= maxRasterImageSide && height <= maxRasterImageSide;
}

function isPngImage(bytes: Buffer): boolean {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(pngSignature)
    || bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR"
    || !fitsRasterImage(bytes.readUInt32BE(16), bytes.readUInt32BE(20))) return false;

  let hasImageData = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const chunk = bytes.toString("latin1", offset + 4, offset + 8);
    offset += 12 + length;
    if (offset > bytes.length || chunk === "acTL") return false;
    if (chunk === "IDAT" && length > 0) hasImageData = true;
    if (chunk === "IEND") return hasImageData && length === 0 && offset === bytes.length;
  }
  return false;
}

function isJpegImage(bytes: Buffer): boolean {
  if (bytes.length < 16 || bytes.readUInt16BE(0) !== 0xffd8
      || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;

  let hasFrame = false;
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (!marker || offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length - 2) return false;
    if (jpegFrameMarkers.has(marker)) {
      if (hasFrame || length < 8 || !fitsRasterImage(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3))) return false;
      hasFrame = true;
    }
    if (marker === 0xda) return hasFrame && offset + length < bytes.length - 2;
    offset += length;
  }
  return false;
}

function isWebpImage(bytes: Buffer): boolean {
  if (bytes.length < 26 || bytes.toString("latin1", 0, 4) !== "RIFF"
    || bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.toString("latin1", 8, 12) !== "WEBP") return false;

  let hasImageData = false;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) return false;
    const chunk = bytes.toString("latin1", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const data = offset + 8;
    const end = data + length;
    offset = end + (length % 2);
    if (offset > bytes.length || chunk === "ANIM" || chunk === "ANMF") return false;

    if (chunk === "VP8X") {
      if (length !== 10 || (bytes[data]! & 0x02) !== 0
        || !fitsRasterImage(bytes.readUIntLE(data + 4, 3) + 1, bytes.readUIntLE(data + 7, 3) + 1)) return false;
    }
    if (chunk === "VP8 ") {
      if (hasImageData || length <= 10 || !bytes.subarray(data + 3, data + 6).equals(webpKeyframe)
        || !fitsRasterImage(bytes.readUInt16LE(data + 6) & 0x3fff, bytes.readUInt16LE(data + 8) & 0x3fff)) return false;
      hasImageData = true;
    }
    if (chunk === "VP8L") {
      if (hasImageData || length <= 5 || bytes[data] !== 0x2f) return false;
      const dimensions = bytes.readUInt32LE(data + 1);
      if (!fitsRasterImage((dimensions & 0x3fff) + 1, ((dimensions >>> 14) & 0x3fff) + 1)) return false;
      hasImageData = true;
    }
  }
  return hasImageData;
}

export function rasterImageContentType(bytes: Buffer): string {
  if (isPngImage(bytes)) return "image/png";
  if (isJpegImage(bytes)) return "image/jpeg";
  if (isWebpImage(bytes)) return "image/webp";
  throw new RequestError(415, "Choose a PNG, JPEG, or WebP image up to 1024 pixels per side.");
}

export function sendRasterImage(reply: FastifyReply, image: RasterImage) {
  return reply.type(image.contentType).headers({
    "Cache-Control": "private, no-store",
    "Content-Disposition": "inline",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  }).send(image.bytes);
}
