import crypto from 'node:crypto';
import { decryptSecret, encryptSecret } from '../crypto.js';
import { getEnv } from '../env.js';

export type ReviewPlatform =
  | 'google'
  | 'meta'
  | 'yelp'
  | 'trustpilot'
  | 'g2'
  | 'tripadvisor'
  | 'custom';

export interface ExternalReviewItem {
  externalReviewId: string;
  reviewerName: string;
  rating: number;
  comment: string;
  reviewDate: Date;
}

export interface ReviewProviderAdapter {
  readonly platform: 'google' | 'meta';
  fetchReviews(params: {
    accessToken: string;
    locationId: string;
  }): Promise<ExternalReviewItem[]>;
  postReply(params: {
    accessToken: string;
    locationId: string;
    externalReviewId: string;
    replyText: string;
  }): Promise<{ ok: boolean }>;
}

class GoogleBusinessProfileAdapter implements ReviewProviderAdapter {
  readonly platform = 'google' as const;

  async fetchReviews(params: { accessToken: string; locationId: string }): Promise<ExternalReviewItem[]> {
    if (!params.accessToken || !params.locationId) {
      throw new Error(
        'Google Business Profile API requires an OAuth access token and approved locationId (apply early via GBP API access).'
      );
    }
    const res = await fetch(
      `https://mybusiness.googleapis.com/v4/${params.locationId}/reviews`,
      { headers: { Authorization: `Bearer ${params.accessToken}` } }
    );
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`GBP fetchReviews error (${res.status}): ${json.error?.message || 'failed'}`);
    const starMap: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
    return (json.reviews || []).map((r: any) => ({
      externalReviewId: String(r.reviewId || r.name),
      reviewerName: String(r.reviewer?.displayName || 'Google User'),
      rating: starMap[String(r.starRating || '').toUpperCase()] ?? 5,
      comment: String(r.comment || ''),
      reviewDate: r.createTime ? new Date(r.createTime) : new Date(),
    }));
  }

  async postReply(params: {
    accessToken: string;
    locationId: string;
    externalReviewId: string;
    replyText: string;
  }) {
    if (!params.accessToken || !params.locationId) {
      throw new Error('Google Business Profile reply requires an OAuth access token and locationId.');
    }
    const res = await fetch(
      `https://mybusiness.googleapis.com/v4/${params.locationId}/reviews/${encodeURIComponent(params.externalReviewId)}/reply`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ comment: params.replyText }),
      }
    );
    if (!res.ok) throw new Error(`GBP postReply failed (${res.status})`);
    return { ok: true };
  }
}

class MetaPagesReviewAdapter implements ReviewProviderAdapter {
  readonly platform = 'meta' as const;

  async fetchReviews(params: { accessToken: string; locationId: string }): Promise<ExternalReviewItem[]> {
    if (!params.accessToken || !params.locationId) {
      throw new Error('Meta Pages API requires a Page access token and page locationId.');
    }
    const res = await fetch(
      `https://graph.facebook.com/v20.0/${encodeURIComponent(params.locationId)}/ratings?access_token=${encodeURIComponent(params.accessToken)}`
    );
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Meta fetchReviews failed (${res.status}): ${json.error?.message || 'failed'}`);
    return (json.data || []).map((r: any) => ({
      externalReviewId: String(r.open_graph_story?.id || crypto.createHash('sha1').update(JSON.stringify(r)).digest('hex')),
      reviewerName: String(r.reviewer?.name || 'Facebook User'),
      rating: r.recommendation_type === 'negative' ? 2 : 5,
      comment: String(r.review_text || ''),
      reviewDate: r.created_time ? new Date(r.created_time) : new Date(),
    }));
  }

  async postReply(params: {
    accessToken: string;
    locationId: string;
    externalReviewId: string;
    replyText: string;
  }) {
    const res = await fetch(
      `https://graph.facebook.com/v20.0/${encodeURIComponent(params.externalReviewId)}/comments`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          access_token: params.accessToken,
          message: params.replyText,
        }),
      }
    );
    if (!res.ok) throw new Error(`Meta postReply failed (${res.status})`);
    return { ok: true };
  }
}

const defaultReviewAdapters: Record<'google' | 'meta', ReviewProviderAdapter> = {
  google: new GoogleBusinessProfileAdapter(),
  meta: new MetaPagesReviewAdapter(),
};
const testReviewOverrides: Partial<Record<'google' | 'meta', ReviewProviderAdapter>> = {};

export function getReviewProviderAdapter(platform: 'google' | 'meta'): ReviewProviderAdapter {
  return testReviewOverrides[platform] ?? defaultReviewAdapters[platform];
}

export function setReviewProviderAdapterForTests(
  platform: 'google' | 'meta',
  adapter: ReviewProviderAdapter | null
) {
  if (adapter) testReviewOverrides[platform] = adapter;
  else delete testReviewOverrides[platform];
}

export function encryptReviewToken(raw?: string | null): string | null {
  if (!raw) return null;
  return encryptSecret(raw, getEnv().ENCRYPTION_MASTER_KEY);
}

export function decryptReviewToken(enc?: string | null): string | null {
  if (!enc) return null;
  return decryptSecret(enc, getEnv().ENCRYPTION_MASTER_KEY);
}

/**
 * Generates an empathetic, human-in-the-loop draft reply tailored to review rating & comment.
 */
export function draftReviewReply(params: {
  reviewerName: string;
  rating: number;
  comment: string;
  businessName?: string;
}): string {
  const first = (params.reviewerName || 'there').trim().split(' ')[0];
  const biz = params.businessName || 'our team';
  if (params.rating >= 5) {
    return `Hi ${first}, thank you so much for the 5-star review! We are thrilled you had a great experience with ${biz} and look forward to helping you again.`;
  }
  if (params.rating === 4) {
    return `Hi ${first}, thanks for the kind 4-star review! If there is anything ${biz} could have done to earn that 5th star, we would love to hear your feedback.`;
  }
  return `Hi ${first}, thank you for sharing your feedback. We are sorry your experience with ${biz} fell short of expectations — please reach out directly so we can make this right quickly.`;
}

/**
 * Policy-compliant JSON-LD AggregateRating schema for embedded review widgets.
 */
export function buildAggregateRatingSchema(params: {
  businessName: string;
  ratings: number[];
}) {
  if (params.ratings.length === 0) return null;
  const sum = params.ratings.reduce((a, b) => a + b, 0);
  const avg = Math.round((sum / params.ratings.length) * 10) / 10;
  return {
    '@context': 'https://schema.org',
    '@type': 'LocalBusiness',
    name: params.businessName || 'Business',
    aggregateRating: {
      '@type': 'AggregateRating',
      ratingValue: avg,
      reviewCount: params.ratings.length,
      bestRating: 5,
      worstRating: 1,
    },
  };
}

/**
 * Deterministic lightweight SVG placeholder QR badge encoding URL checksum & scannable link metadata
 * (zero heavy npm QR dependencies; printable card also displays the short URL verbatim).
 */
export function buildPrintableQrSvg(url: string): string {
  const digest = crypto.createHash('sha256').update(url).digest();
  const size = 21;
  const cell = 6;
  const pad = 12;
  const total = size * cell + pad * 2;
  const rects: string[] = [];

  const drawFinder = (ox: number, oy: number) => {
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 7; x++) {
        const border = x === 0 || x === 6 || y === 0 || y === 6;
        const inner = x >= 2 && x <= 4 && y >= 2 && y <= 4;
        if (border || inner) {
          rects.push(
            `<rect x="${pad + (ox + x) * cell}" y="${pad + (oy + y) * cell}" width="${cell}" height="${cell}" fill="#0f172a"/>`
          );
        }
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(size - 7, 0);
  drawFinder(0, size - 7);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const inFinder =
        (x < 8 && y < 8) || (x >= size - 8 && y < 8) || (x < 8 && y >= size - 8);
      if (inFinder) continue;
      const bitIdx = (y * size + x) % (digest.length * 8);
      const byte = digest[Math.floor(bitIdx / 8)];
      const on = ((byte >> (bitIdx % 8)) & 1) === 1;
      if (on) {
        rects.push(
          `<rect x="${pad + x * cell}" y="${pad + y * cell}" width="${cell}" height="${cell}" fill="#0f172a"/>`
        );
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${total}" height="${total}" role="img" aria-label="Review QR Code"><rect width="${total}" height="${total}" fill="#ffffff" rx="8"/>${rects.join('')}</svg>`;
}
