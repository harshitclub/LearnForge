import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getEnv } from "./env.js";

let internalS3: S3Client | null = null;
let publicS3: S3Client | null = null;

function createClient(endpoint: string): S3Client {
  const env = getEnv();
  return new S3Client({
    // A signed browser PUT has no body at signing time. Avoid signing an empty checksum.
    requestChecksumCalculation: "WHEN_REQUIRED",
    region: env.S3_REGION,
    endpoint,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    credentials: {
      accessKeyId: env.S3_ACCESS_KEY,
      secretAccessKey: env.S3_SECRET_KEY,
    },
  });
}

export function getInternalS3(): S3Client {
  if (!internalS3) internalS3 = createClient(getEnv().S3_ENDPOINT);
  return internalS3;
}

export function getPublicS3(): S3Client {
  if (!publicS3) {
    const env = getEnv();
    publicS3 = createClient(env.S3_PUBLIC_ENDPOINT ?? env.S3_ENDPOINT);
  }
  return publicS3;
}

export async function createPresignedPutUrl(params: {
  key: string;
  contentType: string;
  contentLength: number;
  expiresInSeconds?: number;
}): Promise<string> {
  const env = getEnv();
  const cmd = new PutObjectCommand({
    Bucket: env.S3_BUCKET,
    Key: params.key,
    ContentType: params.contentType,
    ContentLength: params.contentLength,
  });
  return getSignedUrl(getPublicS3(), cmd, {
    expiresIn: params.expiresInSeconds ?? 900,
  });
}

export async function createPresignedGetUrl(params: {
  key: string;
  expiresInSeconds?: number;
  responseContentDisposition?: string;
}): Promise<string> {
  const env = getEnv();
  const cmd = new GetObjectCommand({
    Bucket: env.S3_BUCKET,
    Key: params.key,
    ResponseContentDisposition: params.responseContentDisposition,
  });
  return getSignedUrl(getPublicS3(), cmd, {
    expiresIn: params.expiresInSeconds ?? 900,
  });
}

export async function headStorageObject(key: string) {
  const env = getEnv();
  return getInternalS3().send(new HeadObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
}

export async function copyStorageObject(sourceKey: string, destKey: string, etag?: string) {
  const env = getEnv();
  return getInternalS3().send(
    new CopyObjectCommand({
      Bucket: env.S3_BUCKET,
      CopySourceIfMatch: etag,
      CopySource: `${env.S3_BUCKET}/${sourceKey}`,
      Key: destKey,
    }),
  );
}

export async function deleteStorageObject(key: string) {
  const env = getEnv();
  return getInternalS3().send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
}

export async function putStorageObject(params: {
  key: string;
  body: string | Uint8Array;
  contentType: string;
}) {
  const env = getEnv();
  return getInternalS3().send(
    new PutObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: params.key,
      Body: params.body,
      ContentType: params.contentType,
    }),
  );
}

export async function getStorageObjectText(key: string): Promise<string> {
  const env = getEnv();
  const res = await getInternalS3().send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
  if (!res.Body) {
    throw new Error(`Empty object body for key ${key}`);
  }
  return res.Body.transformToString("utf-8");
}

export async function getStorageObjectByteRange(
  key: string,
  startByte: number,
  endByte: number,
): Promise<Uint8Array> {
  const env = getEnv();
  const res = await getInternalS3().send(
    new GetObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: key,
      Range: `bytes=${startByte}-${endByte}`,
    }),
  );
  if (!res.Body) {
    throw new Error(`Empty object body for key ${key}`);
  }
  return res.Body.transformToByteArray();
}
