import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export type AttachmentRange = { start: number; end: number };

export interface AttachmentStorage {
  put(key: string, bytes: Buffer): Promise<void>;
  open(key: string, range?: AttachmentRange): Promise<Readable>;
  delete(key: string): Promise<void>;
  close?(): void;
}

const OBJECT_KEY = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const S3_TIMEOUT_MS = 45_000;

function checkedKey(key: string) {
  if (!OBJECT_KEY.test(key)) throw new Error("Invalid attachment storage key.");
  return key.toLowerCase();
}

class VolumeStorage implements AttachmentStorage {
  constructor(private readonly directory: string) {}

  async put(key: string, bytes: Buffer) {
    const path = join(this.directory, checkedKey(key));
    // The upload row lock serializes this key, so cleanup can find interrupted writes.
    const partial = path + ".part";
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await rm(partial, { force: true });
    try {
      await writeFile(partial, bytes, { flag: "wx", mode: 0o600, flush: true });
      await rename(partial, path);
    } catch (error) {
      await rm(partial, { force: true }).catch(() => {});
      throw error;
    }
  }

  async open(key: string, range?: AttachmentRange) {
    const file = await open(join(this.directory, checkedKey(key)), "r");
    return file.createReadStream(range);
  }

  async delete(key: string) {
    const path = join(this.directory, checkedKey(key));
    await rm(path, { force: true });
    await rm(path + ".part", { force: true });
  }
}

class BucketStorage implements AttachmentStorage {
  constructor(private readonly client: S3Client, private readonly bucket: string) {}

  private object(key: string) {
    return { Bucket: this.bucket, Key: "eldstad/attachments/" + checkedKey(key) };
  }

  async put(key: string, bytes: Buffer) {
    await this.client.send(new PutObjectCommand({
      ...this.object(key), Body: bytes, ContentLength: bytes.length, ContentType: "application/octet-stream",
    }), { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) });
  }

  async open(key: string, range?: AttachmentRange) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), S3_TIMEOUT_MS);
    try {
      const { Body, ContentRange } = await this.client.send(new GetObjectCommand({
        ...this.object(key),
        Range: range && `bytes=${range.start}-${range.end}`,
      }), { abortSignal: controller.signal });
      if (!(Body instanceof Readable)) throw new Error("Attachment storage returned no download stream.");
      if (range && !ContentRange?.startsWith(`bytes ${range.start}-${range.end}/`)) {
        Body.destroy();
        throw new Error("Attachment storage did not return the requested range.");
      }
      return Body;
    } finally {
      clearTimeout(timeout);
    }
  }

  async delete(key: string) {
    await this.client.send(new DeleteObjectCommand(this.object(key)),
      { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) });
  }

  close() {
    this.client.destroy();
  }
}

function endpointUrl(value: string) {
  const endpoint = URL.parse(value);
  if (!endpoint || !["http:", "https:"].includes(endpoint.protocol)
      || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("ELDSTAD_S3_ENDPOINT must be an HTTP(S) URL without credentials, a query, or a fragment.");
  }
  return endpoint.href;
}

export function createAttachmentStorage(env: NodeJS.ProcessEnv = process.env): AttachmentStorage {
  const bucket = env.ELDSTAD_S3_BUCKET?.trim();
  const endpoint = env.ELDSTAD_S3_ENDPOINT?.trim();
  const region = env.ELDSTAD_S3_REGION?.trim();
  const pathStyle = env.ELDSTAD_S3_FORCE_PATH_STYLE?.trim();
  if (!bucket) {
    if (endpoint || region || pathStyle) throw new Error("Set ELDSTAD_S3_BUCKET to use S3 attachment storage.");
    return new VolumeStorage(resolve(env.ELDSTAD_UPLOAD_DIR?.trim() || "data/uploads"));
  }
  if (pathStyle && pathStyle !== "true" && pathStyle !== "false") {
    throw new Error("ELDSTAD_S3_FORCE_PATH_STYLE must be true or false.");
  }

  const client = new S3Client({
    region: region || env.AWS_REGION?.trim() || "us-east-1",
    forcePathStyle: pathStyle ? pathStyle === "true" : Boolean(endpoint),
    ...(endpoint && {
      endpoint: endpointUrl(endpoint),
      // Compatible servers may not implement Amazon S3's optional checksum headers.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    }),
  });
  return new BucketStorage(client, bucket);
}
