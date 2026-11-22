/**
 * File storage through the S3 protocol: Supabase Storage (STORAGE_* variables)
 * or, before the move, Backblaze B2 (B2_* variables). See env.storage().
 *
 * Browser uploads and downloads never pass through Netlify: the function hands
 * out a presigned URL and the browser talks to storage directly, so a 2 GB clip
 * costs Netlify nothing and never hits a function payload limit.
 *
 *  - AWS SDK >= 3.729 adds CRC32 checksum headers by default, which B2 rejects
 *    and Supabase does not need. `requestChecksumCalculation: "WHEN_REQUIRED"`
 *    switches that off for both.
 *  - Path-style addressing is required by Supabase and avoids DNS trouble on B2.
 */
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env, type StorageConfig } from "./env";
import { HttpError } from "./http";

const makeClient = (c: StorageConfig) =>
  new S3Client({
    region: c.region,
    endpoint: c.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: c.keyId, secretAccessKey: c.secret },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  } as any);

let client: S3Client | null = null;

export const s3 = (): S3Client => {
  if (client) return client;
  if (!env.storageConfigured()) {
    throw new HttpError(503, "File storage is not configured yet (STORAGE_* or B2_* environment variables).", "storage_unconfigured");
  }
  client = makeClient(env.storage());
  return client;
};

export const bucket = (): string => env.storage().bucket;
export const provider = (): "supabase" | "b2" => env.storage().provider;

/* The old Backblaze bucket — read-only use during the one-time migration. */
let legacyClient: S3Client | null = null;
export const legacy = (): { client: S3Client; bucket: string } | null => {
  const c = env.legacyStorage();
  if (!c) return null;
  if (!legacyClient) legacyClient = makeClient(c);
  return { client: legacyClient, bucket: c.bucket };
};

/** List every object (key + size) under a prefix in the given bucket. */
export const listAll = async (cl: S3Client, bkt: string, prefix = ""): Promise<{ key: string; size: number }[]> => {
  const out: { key: string; size: number }[] = [];
  let token: string | undefined;
  do {
    const r = await cl.send(new ListObjectsV2Command({ Bucket: bkt, Prefix: prefix || undefined, ContinuationToken: token }));
    for (const o of r.Contents ?? []) if (o.Key) out.push({ key: o.Key, size: Number(o.Size ?? 0) });
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  return out;
};

export const legacyPresignGet = async (key: string, ttl = 60 * 60 * 6): Promise<string> => {
  const l = legacy();
  if (!l) throw new HttpError(409, "There is no old Backblaze bucket configured to migrate from.");
  return getSignedUrl(l.client, new GetObjectCommand({ Bucket: l.bucket, Key: key }), { expiresIn: ttl });
};

const UPLOAD_TTL = 60 * 60; // 1 hour: long enough for a big clip on salon Wi-Fi
const DOWNLOAD_TTL = 60 * 60 * 6; // 6 hours for inline previews
const ATTACHMENT_TTL = 60 * 30;

export const presignPut = async (key: string, mime: string, size: number) => {
  const cmd = new PutObjectCommand({
    Bucket: bucket(),
    Key: key,
    ContentType: mime || "application/octet-stream",
    ContentLength: size,
  });
  const url = await getSignedUrl(s3(), cmd, { expiresIn: UPLOAD_TTL });
  return {
    url,
    headers: { "content-type": mime || "application/octet-stream" },
    expiresAt: new Date(Date.now() + UPLOAD_TTL * 1000).toISOString(),
  };
};

/**
 * Build a Content-Disposition value storage accepts for any file name.
 * Backblaze rejects the header outright when the RFC 5987 value carries
 * characters outside attr-char — "(" in "Tax Man (Part 2).mp4" broke every
 * download of that file — so the plain fallback is reduced to safe ASCII and
 * the UTF-8 form escapes ' ( ) * ! too, which encodeURIComponent leaves bare.
 */
export const attachmentDisposition = (name: string): string => {
  const ascii = name
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/[^A-Za-z0-9._ -]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-. ]+|[-. ]+$/g, "") || "download";
  const utf8 = encodeURIComponent(name).replace(/['()*!]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
};

export const presignGet = async (key: string, opts: { download?: string; mime?: string; ttl?: number } = {}): Promise<string> => {
  const cmd = new GetObjectCommand({
    Bucket: bucket(),
    Key: key,
    ...(opts.download
      ? { ResponseContentDisposition: attachmentDisposition(opts.download) }
      : {}),
    ...(opts.mime ? { ResponseContentType: opts.mime } : {}),
  });
  return getSignedUrl(s3(), cmd, { expiresIn: opts.ttl ?? (opts.download ? ATTACHMENT_TTL : DOWNLOAD_TTL) });
};

export const headObject = async (key: string): Promise<{ size: number; mime: string } | null> => {
  try {
    const r = await s3().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return { size: Number(r.ContentLength ?? 0), mime: r.ContentType ?? "" };
  } catch (err: any) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === "NotFound") return null;
    throw err;
  }
};

export const deleteObjects = async (keys: string[]): Promise<void> => {
  const list = keys.filter(Boolean);
  if (!list.length) return;
  // Multi-object delete (B2 and Supabase both support it); keep batches at 1000 like S3.
  for (let i = 0; i < list.length; i += 1000) {
    const chunk = list.slice(i, i + 1000);
    if (chunk.length === 1) {
      await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: chunk[0] }));
    } else {
      await s3().send(
        new DeleteObjectsCommand({ Bucket: bucket(), Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true } }),
      );
    }
  }
};

export const getObjectText = async (key: string): Promise<string | null> => {
  try {
    const r = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
    return r.Body ? await r.Body.transformToString() : null;
  } catch (err: any) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === "NoSuchKey") return null;
    throw err;
  }
};

export const putObjectText = async (key: string, body: string, mime: string): Promise<void> => {
  await s3().send(new PutObjectCommand({ Bucket: bucket(), Key: key, Body: body, ContentType: mime }));
};

/** Sum object sizes under a prefix (used for the storage meter). */
export const prefixBytes = async (prefix: string): Promise<number> => {
  let total = 0;
  let token: string | undefined;
  do {
    const r = await s3().send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: prefix, ContinuationToken: token }));
    for (const o of r.Contents ?? []) total += Number(o.Size ?? 0);
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  return total;
};

/* ── Multipart (resumable) uploads ──────────────────────────────────────────
 * Phones on cellular drop long single-request uploads (screen locks, app
 * switches, a dead zone in the parking lot). Big files go up in parts instead:
 * each part is its own small PUT that can be retried, and the browser keeps
 * the upload id so a reload picks up where it stopped. */

const PART_TTL = 60 * 60 * 12; // 12 hours per signed part URL

export const startMultipart = async (key: string, mime: string): Promise<string> => {
  const r = await s3().send(
    new CreateMultipartUploadCommand({ Bucket: bucket(), Key: key, ContentType: mime || "application/octet-stream" }),
  );
  if (!r.UploadId) throw new HttpError(502, "Storage didn't start the upload. Please try again.");
  return r.UploadId;
};

export const signParts = async (key: string, uploadId: string, partNumbers: number[]) =>
  Promise.all(
    partNumbers.map(async (n) => ({
      n,
      url: await getSignedUrl(s3(), new UploadPartCommand({ Bucket: bucket(), Key: key, UploadId: uploadId, PartNumber: n }), {
        expiresIn: PART_TTL,
      }),
    })),
  );

export const finishMultipart = async (key: string, uploadId: string, parts: { n: number; etag: string }[]): Promise<void> => {
  await s3().send(
    new CompleteMultipartUploadCommand({
      Bucket: bucket(),
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: parts.sort((a, b) => a.n - b.n).map((p) => ({ PartNumber: p.n, ETag: p.etag })) },
    }),
  );
};

export const abortMultipart = async (key: string, uploadId: string): Promise<void> => {
  try {
    await s3().send(new AbortMultipartUploadCommand({ Bucket: bucket(), Key: key, UploadId: uploadId }));
  } catch {
    /* already gone */
  }
};
