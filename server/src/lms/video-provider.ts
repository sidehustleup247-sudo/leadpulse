import crypto from 'node:crypto';
import { getEnv } from '../env.js';

export type LmsVideoProviderName = 'mux' | 'cloudflare_stream' | 'bunny_stream';

export interface DirectUploadResult {
  provider: LmsVideoProviderName;
  uploadUrl: string;
  assetId: string;
  playbackId: string;
  expiresAt: string;
}

export interface SignedPlaybackResult {
  provider: LmsVideoProviderName;
  playbackId: string;
  signedUrl: string;
  token: string;
  expiresAtUnix: number;
  expiresAtIso: string;
  ttlSeconds: number;
}

export interface VideoProviderAdapter {
  createDirectUpload(params: {
    provider: LmsVideoProviderName;
    title: string;
    workspaceId: string;
    lessonId: string;
  }): Promise<DirectUploadResult>;
  signPlaybackUrl(params: {
    provider: LmsVideoProviderName;
    playbackId: string;
    viewerUserId: string;
    ttlSeconds?: number;
  }): Promise<SignedPlaybackResult>;
}

function getSigningSecret(): string {
  const env = getEnv();
  return env.LMS_PLAYBACK_SIGNING_SECRET || env.SESSION_SECRET;
}

/**
 * Signs a short-lived HMAC-SHA256 playback token bound to (playbackId, viewerUserId, expUnix).
 * Rejects expired or tampered tokens in verifySignedPlaybackToken().
 */
export function mintSignedPlaybackToken(params: {
  playbackId: string;
  viewerUserId: string;
  ttlSeconds: number;
  nowUnix?: number;
  secret?: string;
}): { token: string; expiresAtUnix: number } {
  const now = params.nowUnix ?? Math.floor(Date.now() / 1000);
  const clampedTtl = Math.max(1, Math.min(3600, Math.floor(params.ttlSeconds)));
  const exp = now + clampedTtl;
  const payload = Buffer.from(
    JSON.stringify({ pid: params.playbackId, uid: params.viewerUserId, exp }),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', params.secret || getSigningSecret())
    .update(payload)
    .digest('base64url');
  return { token: `${payload}.${sig}`, expiresAtUnix: exp };
}

export function verifySignedPlaybackToken(params: {
  token: string;
  expectedPlaybackId: string;
  nowUnix?: number;
  secret?: string;
}): { valid: boolean; viewerUserId?: string; reason?: string } {
  const parts = String(params.token || '').split('.');
  if (parts.length !== 2) return { valid: false, reason: 'Malformed playback token.' };
  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac('sha256', params.secret || getSigningSecret())
    .update(payloadB64)
    .digest('base64url');

  const a = Buffer.from(sigB64, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: 'Invalid playback token signature.' };
  }

  let payload: { pid?: string; uid?: string; exp?: number };
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'Invalid playback token payload.' };
  }

  if (payload.pid !== params.expectedPlaybackId) {
    return { valid: false, reason: 'Token playback ID mismatch.' };
  }
  const now = params.nowUnix ?? Math.floor(Date.now() / 1000);
  if (!payload.exp || now > payload.exp) {
    return { valid: false, reason: 'Signed playback URL has expired.' };
  }
  return { valid: true, viewerUserId: String(payload.uid || '') };
}

/**
 * Generates Bunny Stream SHA-256 token URL (exact documented Bunny CDN token format).
 */
export function buildBunnySignedHlsUrl(params: {
  cdnHost: string;
  videoId: string;
  tokenSecurityKey: string;
  expiresAtUnix: number;
}): string {
  const path = `/${params.videoId}/playlist.m3u8`;
  const raw = `${params.tokenSecurityKey}${path}${params.expiresAtUnix}`;
  const hash = crypto
    .createHash('sha256')
    .update(raw)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
  const host = params.cdnHost.replace(/^https?:\/\//, '').replace(/\/$/, '');
  return `https://${host}${path}?token=${hash}&expires=${params.expiresAtUnix}`;
}

export function isVideoProviderConfigured(provider?: LmsVideoProviderName): boolean {
  const env = getEnv();
  const p = provider || env.LMS_VIDEO_PROVIDER;
  if (p === 'mux') return Boolean(env.MUX_TOKEN_ID && env.MUX_TOKEN_SECRET);
  if (p === 'cloudflare_stream') {
    return Boolean(env.CLOUDFLARE_STREAM_ACCOUNT_ID && env.CLOUDFLARE_STREAM_API_TOKEN);
  }
  return Boolean(env.BUNNY_STREAM_LIBRARY_ID && env.BUNNY_STREAM_API_KEY);
}

class RealMultiVideoProviderAdapter implements VideoProviderAdapter {
  async createDirectUpload(params: {
    provider: LmsVideoProviderName;
    title: string;
    workspaceId: string;
    lessonId: string;
  }): Promise<DirectUploadResult> {
    const env = getEnv();
    const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();

    if (params.provider === 'mux') {
      if (!env.MUX_TOKEN_ID || !env.MUX_TOKEN_SECRET) {
        throw new Error('Mux is not configured. Set MUX_TOKEN_ID and MUX_TOKEN_SECRET in .env.');
      }
      const basic = Buffer.from(`${env.MUX_TOKEN_ID}:${env.MUX_TOKEN_SECRET}`).toString('base64');
      const res = await fetch('https://api.mux.com/video/v1/uploads', {
        method: 'POST',
        headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cors_origin: env.APP_ORIGIN,
          new_asset_settings: {
            // Strictly signed playback policy — NEVER public!
            playback_policy: ['signed'],
            passthrough: `${params.workspaceId}:${params.lessonId}`,
          },
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { data?: { id?: string; url?: string }; error?: { messages?: string[] } };
      if (!res.ok || !json.data?.url) {
        throw new Error(`Mux direct upload failed (${res.status}): ${json.error?.messages?.[0] || 'error'}`);
      }
      return {
        provider: 'mux',
        uploadUrl: json.data.url,
        assetId: String(json.data.id || ''),
        playbackId: String(json.data.id || ''),
        expiresAt,
      };
    }

    if (params.provider === 'cloudflare_stream') {
      if (!env.CLOUDFLARE_STREAM_ACCOUNT_ID || !env.CLOUDFLARE_STREAM_API_TOKEN) {
        throw new Error(
          'Cloudflare Stream is not configured. Set CLOUDFLARE_STREAM_ACCOUNT_ID and CLOUDFLARE_STREAM_API_TOKEN in .env.'
        );
      }
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CLOUDFLARE_STREAM_ACCOUNT_ID)}/stream/direct_upload`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.CLOUDFLARE_STREAM_API_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            maxDurationSeconds: 14400,
            requireSignedURLs: true,
            meta: { name: params.title, workspaceId: params.workspaceId, lessonId: params.lessonId },
          }),
        }
      );
      const json = (await res.json().catch(() => ({}))) as {
        result?: { uploadURL?: string; uid?: string };
        errors?: Array<{ message?: string }>;
      };
      if (!res.ok || !json.result?.uploadURL || !json.result?.uid) {
        throw new Error(`Cloudflare Stream direct upload failed (${res.status}): ${json.errors?.[0]?.message || 'error'}`);
      }
      return {
        provider: 'cloudflare_stream',
        uploadUrl: json.result.uploadURL,
        assetId: json.result.uid,
        playbackId: json.result.uid,
        expiresAt,
      };
    }

    // Bunny Stream
    if (!env.BUNNY_STREAM_LIBRARY_ID || !env.BUNNY_STREAM_API_KEY) {
      throw new Error('Bunny Stream is not configured. Set BUNNY_STREAM_LIBRARY_ID and BUNNY_STREAM_API_KEY in .env.');
    }
    const res = await fetch(
      `https://video.bunnycdn.com/library/${encodeURIComponent(env.BUNNY_STREAM_LIBRARY_ID)}/videos`,
      {
        method: 'POST',
        headers: { AccessKey: env.BUNNY_STREAM_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: params.title }),
      }
    );
    const json = (await res.json().catch(() => ({}))) as { guid?: string; message?: string };
    if (!res.ok || !json.guid) {
      throw new Error(`Bunny Stream create video failed (${res.status}): ${json.message || 'error'}`);
    }
    return {
      provider: 'bunny_stream',
      uploadUrl: `https://video.bunnycdn.com/library/${encodeURIComponent(env.BUNNY_STREAM_LIBRARY_ID)}/videos/${encodeURIComponent(json.guid)}`,
      assetId: json.guid,
      playbackId: json.guid,
      expiresAt,
    };
  }

  async signPlaybackUrl(params: {
    provider: LmsVideoProviderName;
    playbackId: string;
    viewerUserId: string;
    ttlSeconds?: number;
  }): Promise<SignedPlaybackResult> {
    const env = getEnv();
    const ttl = Math.max(1, Math.min(3600, params.ttlSeconds ?? env.LMS_PLAYBACK_TTL_SECONDS ?? 300));
    const { token, expiresAtUnix } = mintSignedPlaybackToken({
      playbackId: params.playbackId,
      viewerUserId: params.viewerUserId,
      ttlSeconds: ttl,
    });
    const expiresAtIso = new Date(expiresAtUnix * 1000).toISOString();

    if (params.provider === 'mux' && env.MUX_SIGNING_KEY_ID && env.MUX_SIGNING_PRIVATE_KEY) {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: env.MUX_SIGNING_KEY_ID })).toString('base64url');
      const body = Buffer.from(JSON.stringify({ sub: params.playbackId, aud: 'v', exp: expiresAtUnix })).toString('base64url');
      const keyPem = env.MUX_SIGNING_PRIVATE_KEY.replace(/\\n/g, '\n');
      const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${body}`), keyPem).toString('base64url');
      const muxJwt = `${header}.${body}.${sig}`;
      return {
        provider: 'mux',
        playbackId: params.playbackId,
        signedUrl: `https://stream.mux.com/${encodeURIComponent(params.playbackId)}.m3u8?token=${muxJwt}`,
        token: muxJwt,
        expiresAtUnix,
        expiresAtIso,
        ttlSeconds: ttl,
      };
    }

    if (params.provider === 'bunny_stream' && env.BUNNY_STREAM_TOKEN_KEY && env.BUNNY_STREAM_CDN_HOST) {
      const signedUrl = buildBunnySignedHlsUrl({
        cdnHost: env.BUNNY_STREAM_CDN_HOST,
        videoId: params.playbackId,
        tokenSecurityKey: env.BUNNY_STREAM_TOKEN_KEY,
        expiresAtUnix,
      });
      return {
        provider: 'bunny_stream',
        playbackId: params.playbackId,
        signedUrl,
        token,
        expiresAtUnix,
        expiresAtIso,
        ttlSeconds: ttl,
      };
    }

    // Default signed proxy playback token verified by /api/lms/video/signed-stream/:playbackId
    // Enforces strict short-lived expiration + HMAC verification (never exposes raw public MP4s!).
    const baseOrigin = env.APP_ORIGIN.replace(/\/$/, '');
    return {
      provider: params.provider,
      playbackId: params.playbackId,
      signedUrl: `${baseOrigin}/api/lms/video/signed-stream/${encodeURIComponent(params.playbackId)}?token=${encodeURIComponent(token)}`,
      token,
      expiresAtUnix,
      expiresAtIso,
      ttlSeconds: ttl,
    };
  }
}

let activeVideoAdapter: VideoProviderAdapter = new RealMultiVideoProviderAdapter();

export function getVideoProviderAdapter(): VideoProviderAdapter {
  return activeVideoAdapter;
}

export function setVideoProviderAdapterForTests(adapter: VideoProviderAdapter | null) {
  activeVideoAdapter = adapter ?? new RealMultiVideoProviderAdapter();
}
