import crypto from 'node:crypto';

export interface AbVariantLite {
  id: string;
  name: string;
  weight: number;
  isControl: boolean;
  impressionsCount: number;
  conversionsCount: number;
  revenueCents: number;
}

/**
 * Picks a variant deterministically from a sticky visitor key using traffic weights.
 * Guarantees the same visitor key ALWAYS sees the exact same variant for an experiment.
 */
export function selectStickyVariant<T extends { id: string; weight: number }>(
  variants: T[],
  visitorKey: string,
  experimentId: string,
  preferredVariantId?: string | null
): T | null {
  if (!variants || variants.length === 0) return null;
  if (preferredVariantId) {
    const match = variants.find((v) => v.id === preferredVariantId);
    if (match) return match;
  }
  const totalWeight = variants.reduce((sum, v) => sum + Math.max(1, v.weight || 1), 0);
  const digest = crypto
    .createHash('sha256')
    .update(`${experimentId}:${visitorKey}`)
    .digest();
  const bucket = digest.readUInt32BE(0) % totalWeight;
  let cursor = 0;
  for (const v of variants) {
    cursor += Math.max(1, v.weight || 1);
    if (bucket < cursor) return v;
  }
  return variants[0];
}

export function computeVariantStats(v: AbVariantLite) {
  const impressions = Math.max(0, v.impressionsCount || 0);
  const conversions = Math.max(0, v.conversionsCount || 0);
  const revenueCents = Math.max(0, v.revenueCents || 0);
  const conversionRatePct = impressions > 0 ? Number(((conversions / impressions) * 100).toFixed(2)) : 0;
  const revenuePerVisitorCents = impressions > 0 ? Math.round(revenueCents / impressions) : 0;
  return {
    ...v,
    conversionRatePct,
    revenuePerVisitorCents,
  };
}
