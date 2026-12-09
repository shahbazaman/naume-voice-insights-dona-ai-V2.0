import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../../config/env.js';
import type { StorageProvider } from './types.js';

/** Any S3-compatible service (Cloudflare R2, Backblaze B2, MinIO, AWS S3). The bucket must stay private. */
export class S3Storage implements StorageProvider {
  readonly name = 's3';
  private client = new S3Client({
    region: env().STORAGE_REGION,
    endpoint: env().STORAGE_ENDPOINT || undefined,
    forcePathStyle: Boolean(env().STORAGE_ENDPOINT),
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: env().STORAGE_ACCESS_KEY!.trim(), secretAccessKey: env().STORAGE_SECRET_KEY!.trim() },
  });
  private bucket = env().STORAGE_BUCKET!;

  async createUploadTarget(key: string, mimeType: string, size: number) {
    const ttl = env().SIGNED_URL_TTL_SEC;
    const cmd = new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: mimeType, ContentLength: size, ServerSideEncryption: undefined });
    const url = await getSignedUrl(this.client, cmd, { expiresIn: ttl, signableHeaders: new Set(['content-type', 'content-length']) });
    return { url, method: 'PUT' as const, headers: { 'Content-Type': mimeType }, expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
  }
  async createDownloadUrl(key: string, filename: string, mimeType?: string) {
    const safe = filename.replace(/[^\w.-]/g, '_').slice(0, 120) || 'recording';
    const cmd = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ResponseContentDisposition: `inline; filename="${safe}"`,
      ...(mimeType ? { ResponseContentType: mimeType } : {}),
    });
    return getSignedUrl(this.client, cmd, { expiresIn: env().SIGNED_URL_TTL_SEC });
  }
  async head(key: string) {
    try {
      const r = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: Number(r.ContentLength ?? 0) };
    } catch { return null; }
  }
  async readHead(key: string, bytes: number) {
    const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=0-${bytes - 1}` }));
    return Buffer.from(await r.Body!.transformToByteArray());
  }
  async downloadToFile(key: string, dest: string) {
    const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    await pipeline(r.Body as Readable, createWriteStream(dest));
  }
  async delete(key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}
