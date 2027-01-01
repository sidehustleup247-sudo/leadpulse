import { parse as parseCsv } from 'csv-parse/sync';
import { and, eq, inArray } from 'drizzle-orm';
import { decryptSecret } from '../crypto.js';
import { withTenantDb } from '../db/index.js';
import { mediaAssets, socialAccounts, socialPosts } from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { getZonedParts, isValidIanaTimezone } from '../calendars/availability.js';
import { createPresignedDownloadUrl } from '../storage.js';

export type SocialPlatform = 'facebook' | 'instagram' | 'linkedin' | 'x' | 'youtube' | 'tiktok';
export type SocialPostStatus = 'draft' | 'needs_approval' | 'scheduled' | 'publishing' | 'published' | 'failed';

export class SocialPublishNotConfiguredError extends Error {
  readonly code = 'SOCIAL_PUBLISH_UNCONFIGURED';
  constructor(message: string) {
    super(message);
    this.name = 'SocialPublishNotConfiguredError';
  }
}

export class SocialApprovalLockedError extends Error {
  readonly code = 'APPROVAL_LOCKED';
  constructor(message = 'This post requires client approval before it can be scheduled or published.') {
    super(message);
    this.name = 'SocialApprovalLockedError';
  }
}

export const PLATFORM_LIMITS: Record<
  SocialPlatform,
  { charLimit: number; maxHashtagsWarn: number; requiresMedia: boolean; requiresVideo: boolean; maxMedia: number; aspectRange?: [number, number] }
> = {
  x: { charLimit: 280, maxHashtagsWarn: 3, requiresMedia: false, requiresVideo: false, maxMedia: 4 },
  instagram: { charLimit: 2200, maxHashtagsWarn: 30, requiresMedia: true, requiresVideo: false, maxMedia: 10, aspectRange: [0.8, 1.91] },
  facebook: { charLimit: 63206, maxHashtagsWarn: 5, requiresMedia: false, requiresVideo: false, maxMedia: 10 },
  linkedin: { charLimit: 3000, maxHashtagsWarn: 5, requiresMedia: false, requiresVideo: false, maxMedia: 9 },
  youtube: { charLimit: 5000, maxHashtagsWarn: 15, requiresMedia: true, requiresVideo: true, maxMedia: 1 },
  tiktok: { charLimit: 2200, maxHashtagsWarn: 10, requiresMedia: true, requiresVideo: true, maxMedia: 1 },
};

export interface MediaMeta {
  id?: string;
  mimeType: string;
  width?: number;
  height?: number;
  url?: string;
}

export function validateSocialPostForPlatforms(params: {
  caption: string;
  networkOverrides?: Record<string, { caption?: string; hashtags?: string[] }>;
  platforms: SocialPlatform[];
  media?: MediaMeta[];
}) {
  const mediaList = params.media || [];
  return params.platforms.map((platform) => {
    const lim = PLATFORM_LIMITS[platform];
    const override = params.networkOverrides?.[platform];
    const extraTags = (override?.hashtags || []).map((t) => (t.startsWith('#') ? t : `#${t}`)).join(' ');
    const baseCap = (override?.caption?.trim() ? override.caption : params.caption).trim();
    const effectiveCaption = extraTags ? `${baseCap}\n${extraTags}`.trim() : baseCap;
    const charCount = [...effectiveCaption].length;
    const hashtags = effectiveCaption.match(/#[a-zA-Z0-9_]+/g) || [];
    const warnings: string[] = [];
    const errors: string[] = [];

    if (!effectiveCaption) errors.push(`${platform}: caption cannot be empty.`);
    if (charCount > lim.charLimit) errors.push(`${platform}: caption exceeds ${lim.charLimit} character limit (${charCount}).`);
    if (hashtags.length > lim.maxHashtagsWarn) warnings.push(`${platform}: ${hashtags.length} hashtags (recommended <= ${lim.maxHashtagsWarn}).`);
    if (lim.requiresMedia && mediaList.length === 0) errors.push(`${platform}: at least 1 media attachment is required.`);
    if (lim.requiresVideo && !mediaList.some((m) => String(m.mimeType || '').startsWith('video/'))) {
      errors.push(`${platform}: requires a video file.`);
    }
    if (mediaList.length > lim.maxMedia) warnings.push(`${platform}: max ${lim.maxMedia} media items supported.`);
    if (lim.aspectRange) {
      const [minR, maxR] = lim.aspectRange;
      for (const m of mediaList) {
        if (m.width && m.height && m.height > 0) {
          const ratio = m.width / m.height;
          if (ratio < minR || ratio > maxR) {
            warnings.push(`${platform}: image aspect ratio ${ratio.toFixed(2)}:1 is outside ideal ${minR}–${maxR}:1 range.`);
          }
        }
      }
    }

    return {
      platform,
      effectiveCaption,
      charCount,
      charLimit: lim.charLimit,
      overLimit: charCount > lim.charLimit,
      hashtagCount: hashtags.length,
      warnings,
      errors,
    };
  });
}

/**
 * Converts wall-clock YYYY-MM-DD + HH:MM in any IANA timezone to an accurate UTC Date (DST-safe iterative offset).
 */
export function resolveLocalDateTimeToUtc(dateStr: string, timeStr: string, timezone = 'UTC'): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}:\d{2}$/.test(timeStr)) {
    throw new Error('Date must be YYYY-MM-DD and time must be HH:MM.');
  }
  const tz = isValidIanaTimezone(timezone) ? timezone : 'UTC';
  const [y, mo, d] = dateStr.split('-').map(Number);
  const [h, mi] = timeStr.split(':').map(Number);
  const targetNaiveMs = Date.UTC(y, mo - 1, d, h, mi, 0, 0);

  let guessMs = targetNaiveMs;
  for (let i = 0; i < 3; i++) {
    const p = getZonedParts(new Date(guessMs), tz);
    const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
    const diff = targetNaiveMs - localAsUtc;
    if (diff === 0) break;
    guessMs += diff;
  }
  return new Date(guessMs);
}

/**
 * Approval Lock: blocks scheduling or publishing a post that requires client approval until signed off.
 */
export function canScheduleOrPublishPost(post: {
  status: string;
  approvedAt?: Date | string | null;
  approvalBy?: string | null;
}): { allowed: boolean; reason?: string } {
  if (post.status === 'needs_approval' && (!post.approvedAt || !post.approvalBy)) {
    return { allowed: false, reason: 'Post is locked pending client approval.' };
  }
  return { allowed: true };
}

export function parseSocialPostsCsv(csvText: string): Array<{
  caption: string;
  platforms: SocialPlatform[];
  scheduledAt: Date | null;
  timezone: string;
}> {
  const rows = parseCsv(csvText, { columns: true, skip_empty_lines: true, trim: true }) as Array<Record<string, string>>;
  const allowed = new Set<string>(Object.keys(PLATFORM_LIMITS));
  return rows
    .map((r) => {
      const caption = String(r.caption || r.text || '').trim();
      const platforms = String(r.platforms || r.platform || 'linkedin')
        .split(/[|,; ]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s): s is SocialPlatform => allowed.has(s));
      const tz = isValidIanaTimezone(r.timezone || 'UTC') ? String(r.timezone || 'UTC') : 'UTC';
      const dateStr = String(r.scheduled_date || r.date || '').trim();
      const timeStr = String(r.scheduled_time || r.time || '09:00').trim();
      const scheduledAt = dateStr ? resolveLocalDateTimeToUtc(dateStr, /^\d{2}:\d{2}$/.test(timeStr) ? timeStr : '09:00', tz) : null;
      return { caption, platforms, scheduledAt, timezone: tz };
    })
    .filter((r) => r.caption.length > 0 && r.platforms.length > 0);
}

export interface PublishInput {
  externalAccountId: string;
  accessToken: string;
  caption: string;
  mediaUrls: string[];
  isVideo?: boolean;
}

export interface SocialPublishAdapter {
  platform: SocialPlatform;
  publish(input: PublishInput): Promise<{ externalPostId: string }>;
}

let fetchOverride: typeof fetch | null = null;
export function setPlannerFetchForTests(fn: typeof fetch | null) {
  fetchOverride = fn;
}
const activeFetch = () => fetchOverride ?? globalThis.fetch;

const facebookAdapter: SocialPublishAdapter = {
  platform: 'facebook',
  async publish(input) {
    if (!input.accessToken || !input.externalAccountId) {
      throw new SocialPublishNotConfiguredError('Connect a Facebook Page access token and Page ID first.');
    }
    const ver = process.env.META_GRAPH_API_VERSION || 'v21.0';
    const hasImg = input.mediaUrls[0] && !input.isVideo;
    const url = hasImg
      ? `https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(input.externalAccountId)}/photos`
      : `https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(input.externalAccountId)}/feed`;
    const body = hasImg
      ? { url: input.mediaUrls[0], caption: input.caption }
      : { message: input.caption };
    const res = await activeFetch()(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as { id?: string; post_id?: string; error?: { message?: string } };
    if (!res.ok) throw new Error(data?.error?.message || `Facebook publish failed (HTTP ${res.status})`);
    return { externalPostId: String(data.post_id || data.id || '') };
  },
};

const instagramAdapter: SocialPublishAdapter = {
  platform: 'instagram',
  async publish(input) {
    if (!input.accessToken || !input.externalAccountId) {
      throw new SocialPublishNotConfiguredError('Connect an Instagram Business Account ID and Meta access token first.');
    }
    if (!input.mediaUrls[0]) {
      throw new Error('Instagram publishing requires at least one public/signed media URL.');
    }
    const ver = process.env.META_GRAPH_API_VERSION || 'v21.0';
    // Step 1: Create media container
    const createRes = await activeFetch()(`https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(input.externalAccountId)}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(input.isVideo ? { media_type: 'REELS', video_url: input.mediaUrls[0] } : { image_url: input.mediaUrls[0] }),
        caption: input.caption,
      }),
    });
    const created = (await createRes.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
    if (!createRes.ok || !created.id) throw new Error(created?.error?.message || `IG container create failed (HTTP ${createRes.status})`);

    // Step 2: Publish container
    const pubRes = await activeFetch()(`https://graph.facebook.com/${encodeURIComponent(ver)}/${encodeURIComponent(input.externalAccountId)}/media_publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ creation_id: created.id }),
    });
    const pubData = (await pubRes.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
    if (!pubRes.ok || !pubData.id) throw new Error(pubData?.error?.message || `IG media_publish failed (HTTP ${pubRes.status})`);
    return { externalPostId: String(pubData.id) };
  },
};

const linkedinAdapter: SocialPublishAdapter = {
  platform: 'linkedin',
  async publish(input) {
    if (!input.accessToken || !input.externalAccountId) {
      throw new SocialPublishNotConfiguredError('Connect a LinkedIn OAuth token and author URN (urn:li:person:... or urn:li:organization:...) first.');
    }
    const author = input.externalAccountId.startsWith('urn:li:') ? input.externalAccountId : `urn:li:organization:${input.externalAccountId}`;
    const res = await activeFetch()('https://api.linkedin.com/rest/posts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        'LinkedIn-Version': '202405',
        'X-Restli-Protocol-Version': '2.0.0',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        author,
        commentary: input.caption,
        visibility: 'PUBLIC',
        distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: 'PUBLISHED',
      }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`LinkedIn publish failed (HTTP ${res.status}): ${txt.slice(0, 180)}`);
    }
    return { externalPostId: String(res.headers.get('x-restli-id') || `li_${Date.now()}`) };
  },
};

const xAdapter: SocialPublishAdapter = {
  platform: 'x',
  async publish(input) {
    if (!input.accessToken) {
      throw new SocialPublishNotConfiguredError('Connect an X (Twitter) API v2 OAuth2 user token first.');
    }
    const res = await activeFetch()('https://api.twitter.com/2/tweets', {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: input.caption.slice(0, 280) }),
    });
    const data = (await res.json().catch(() => ({}))) as { data?: { id?: string }; detail?: string };
    if (!res.ok || !data?.data?.id) throw new Error(data?.detail || `X API v2 publish failed (HTTP ${res.status})`);
    return { externalPostId: String(data.data.id) };
  },
};

const youtubeAdapter: SocialPublishAdapter = {
  platform: 'youtube',
  async publish() {
    throw new SocialPublishNotConfiguredError('YouTube Data API v3 publishing requires OAuth YouTube upload credentials & Google quota approval.');
  },
};

const tiktokAdapter: SocialPublishAdapter = {
  platform: 'tiktok',
  async publish() {
    throw new SocialPublishNotConfiguredError('TikTok Content Posting API requires Partner API approval & user OAuth credentials.');
  },
};

const adapterMap = new Map<SocialPlatform, SocialPublishAdapter>([
  ['facebook', facebookAdapter],
  ['instagram', instagramAdapter],
  ['linkedin', linkedinAdapter],
  ['x', xAdapter],
  ['youtube', youtubeAdapter],
  ['tiktok', tiktokAdapter],
]);

export function getSocialPublishAdapter(platform: SocialPlatform): SocialPublishAdapter {
  return adapterMap.get(platform)!;
}

export function setSocialPlannerAdapterForTests(platform: SocialPlatform, adapter: SocialPublishAdapter | null) {
  if (adapter) {
    adapterMap.set(platform, adapter);
    return;
  }
  if (platform === 'facebook') adapterMap.set(platform, facebookAdapter);
  else if (platform === 'instagram') adapterMap.set(platform, instagramAdapter);
  else if (platform === 'linkedin') adapterMap.set(platform, linkedinAdapter);
  else if (platform === 'x') adapterMap.set(platform, xAdapter);
  else if (platform === 'youtube') adapterMap.set(platform, youtubeAdapter);
  else adapterMap.set(platform, tiktokAdapter);
}

/**
 * Idempotent BullMQ publishing handler:
 * - Blocks unapproved `needs_approval` posts.
 * - Skips already-published posts and any platform already recorded in `external_post_ids_json`.
 * - Records error log & emits `social_post.failed` for email/push alerting on failure.
 */
export async function executeSocialPostPublish(params: {
  postId: string;
  workspaceId: string;
  actorUserId: string;
}) {
  const ctx = await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    const [post] = await tx.select().from(socialPosts).where(and(eq(socialPosts.id, params.postId), eq(socialPosts.workspaceId, params.workspaceId))).limit(1);
    if (!post) return null;
    const accts = await tx.select().from(socialAccounts).where(eq(socialAccounts.workspaceId, params.workspaceId));
    const mediaIds = Array.isArray(post.mediaAssetIdsJson) ? post.mediaAssetIdsJson : [];
    const assets = mediaIds.length
      ? await tx.select().from(mediaAssets).where(and(eq(mediaAssets.workspaceId, params.workspaceId), inArray(mediaAssets.id, mediaIds)))
      : [];
    return { post, accts, assets };
  });

  if (!ctx) return { skipped: true, reason: 'post_not_found' };
  const { post, accts, assets } = ctx;

  if (post.status === 'published') {
    return { skipped: true, reason: 'already_published', externalPostIds: post.externalPostIdsJson };
  }
  const approval = canScheduleOrPublishPost(post);
  if (!approval.allowed) {
    throw new SocialApprovalLockedError(approval.reason);
  }

  await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
    tx.update(socialPosts).set({ status: 'publishing', updatedAt: new Date() }).where(eq(socialPosts.id, post.id))
  );

  const encKey = getEnv().ENCRYPTION_MASTER_KEY;
  const mediaUrls: string[] = [];
  let hasVideo = false;
  for (const a of assets) {
    if (String(a.mimeType || '').startsWith('video/')) hasVideo = true;
    try {
      const signed = await createPresignedDownloadUrl({ objectKey: a.objectKey, downloadFilename: a.originalFilename, expiresInSeconds: 600 });
      mediaUrls.push(signed.downloadUrl);
    } catch {
      // Storage unconfigured in local test — keep honest empty URL list
    }
  }

  const externalIds: Record<string, string> = { ...(post.externalPostIdsJson || {}) };
  const errors: string[] = [];
  const targets = (post.targetPlatformsJson || []) as SocialPlatform[];

  for (const platform of targets) {
    // Idempotency guard: never double-publish to a platform that already succeeded!
    if (externalIds[platform]) continue;

    const acct = accts.find((a) => a.platform === platform);
    const token = acct?.accessTokenEncrypted ? decryptSecret(acct.accessTokenEncrypted, encKey) : '';
    const override = (post.networkOverridesJson || {})[platform];
    const effectiveCaption = override?.caption?.trim() ? override.caption.trim() : post.caption;
    try {
      const res = await getSocialPublishAdapter(platform).publish({
        externalAccountId: acct?.externalAccountId || '',
        accessToken: token,
        caption: effectiveCaption,
        mediaUrls,
        isVideo: hasVideo,
      });
      externalIds[platform] = res.externalPostId;
    } catch (err) {
      errors.push(`${platform}: ${err instanceof Error ? err.message : 'publish failed'}`);
    }
  }

  const allDone = errors.length === 0 && targets.length > 0;
  await withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, (tx) =>
    tx
      .update(socialPosts)
      .set({
        status: allDone ? 'published' : 'failed',
        externalPostIdsJson: externalIds,
        errorLog: errors.join('\n'),
        retryCount: allDone ? post.retryCount : post.retryCount + 1,
        publishedAt: allDone ? new Date() : post.publishedAt,
        updatedAt: new Date(),
      })
      .where(eq(socialPosts.id, post.id))
  );

  await domainEvents.emit({
    type: allDone ? 'social_post.published' : 'social_post.failed',
    workspaceId: params.workspaceId,
    actorUserId: params.actorUserId,
    entityType: 'social_post',
    entityId: post.id,
    payload: { externalPostIds: externalIds, errors },
  });

  if (!allDone) {
    throw new Error(errors.join('; ') || 'No target platforms configured.');
  }

  return { skipped: false, status: 'published', externalPostIds: externalIds };
}
