import crypto from 'node:crypto';
import path from 'node:path';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getEnv } from './env.js';

let s3Client: S3Client | null = null;

function sanitizeFilename(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base.slice(0, 120) || 'upload.bin';
}

export function buildPrivateObjectKey(workspaceId: string, filename: string): string {
  const safeName = sanitizeFilename(filename);
  const id = crypto.randomUUID();
  return `workspaces/${workspaceId}/uploads/${id}-${safeName}`;
}

function getS3Client(): S3Client {
  if (s3Client) return s3Client;
  const env = getEnv();
  if (!env.STORAGE_ACCESS_KEY_ID || !env.STORAGE_SECRET_ACCESS_KEY) {
    throw new Error('STORAGE_ACCESS_KEY_ID and STORAGE_SECRET_ACCESS_KEY are required for S3/R2 storage.');
  }
  s3Client = new S3Client({
    region: env.STORAGE_REGION || 'auto',
    endpoint: env.STORAGE_ENDPOINT || undefined,
    credentials: {
      accessKeyId: env.STORAGE_ACCESS_KEY_ID,
      secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY,
    },
    forcePathStyle: env.STORAGE_PROVIDER === 'r2',
  });
  return s3Client;
}

export async function createPresignedUploadUrl(params: {
  objectKey: string;
  mimeType: string;
  sizeBytes: number;
  expiresInSeconds?: number;
}): Promise<{ provider: string; bucket: string; uploadUrl: string; expiresIn: number }> {
  const env = getEnv();
  const expiresIn = params.expiresInSeconds ?? 300;

  if (env.STORAGE_PROVIDER === 'supabase') {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for STORAGE_PROVIDER=supabase.');
    }
    const base = env.SUPABASE_URL.replace(/\/$/, '');
    const res = await fetch(
      `${base}/storage/v1/object/upload/sign/${encodeURIComponent(env.STORAGE_BUCKET)}/${params.objectKey}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ upsert: false }),
      }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Supabase Storage signed upload failed (${res.status}): ${txt}`);
    }
    const data = (await res.json()) as { url?: string };
    if (!data.url) throw new Error('Supabase Storage did not return a signed upload URL.');
    return {
      provider: 'supabase',
      bucket: env.STORAGE_BUCKET,
      uploadUrl: data.url.startsWith('http') ? data.url : `${base}/storage/v1${data.url}`,
      expiresIn,
    };
  }

  const command = new PutObjectCommand({
    Bucket: env.STORAGE_BUCKET,
    Key: params.objectKey,
    ContentType: params.mimeType,
    ContentLength: params.sizeBytes,
  });
  const uploadUrl = await getSignedUrl(getS3Client(), command, { expiresIn });
  return {
    provider: env.STORAGE_PROVIDER,
    bucket: env.STORAGE_BUCKET,
    uploadUrl,
    expiresIn,
  };
}

export async function createPresignedDownloadUrl(params: {
  objectKey: string;
  downloadFilename: string;
  expiresInSeconds?: number;
}): Promise<{ downloadUrl: string; expiresIn: number }> {
  const env = getEnv();
  const expiresIn = params.expiresInSeconds ?? 180;
  const safeDownloadName = sanitizeFilename(params.downloadFilename);

  if (env.STORAGE_PROVIDER === 'supabase') {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for STORAGE_PROVIDER=supabase.');
    }
    const base = env.SUPABASE_URL.replace(/\/$/, '');
    const res = await fetch(
      `${base}/storage/v1/object/sign/${encodeURIComponent(env.STORAGE_BUCKET)}/${params.objectKey}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ expiresIn, download: safeDownloadName }),
      }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Supabase Storage signed download failed (${res.status}): ${txt}`);
    }
    const data = (await res.json()) as { signedURL?: string };
    if (!data.signedURL) throw new Error('Supabase Storage did not return a signed URL.');
    return {
      downloadUrl: data.signedURL.startsWith('http')
        ? data.signedURL
        : `${base}/storage/v1${data.signedURL}`,
      expiresIn,
    };
  }

  const command = new GetObjectCommand({
    Bucket: env.STORAGE_BUCKET,
    Key: params.objectKey,
    ResponseContentDisposition: `attachment; filename="${safeDownloadName}"`,
  });
  const downloadUrl = await getSignedUrl(getS3Client(), command, { expiresIn });
  return { downloadUrl, expiresIn };
}
