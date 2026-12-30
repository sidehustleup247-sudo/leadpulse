export type AttributionModel =
  | 'first_touch'
  | 'last_touch'
  | 'linear'
  | 'time_decay'
  | 'position_based';

export interface Touchpoint {
  id?: string;
  campaign: string;
  source: string;
  occurredAt: Date;
}

export interface AttributedTouch {
  campaign: string;
  source: string;
  weight: number;
  revenueCents: number;
}

/**
 * Computes exact multi-touch revenue attribution across all 5 standard models:
 * - first_touch (100% first)
 * - last_touch (100% last)
 * - linear (equal split)
 * - time_decay (exponential 7-day half-life favoring recent touches)
 * - position_based (40% first / 20% middle / 40% last)
 *
 * Guarantees integer cent reconciliation so SUM(revenueCents) === totalRevenueCents EXACTLY!
 */
export function attributeRevenue(params: {
  model: AttributionModel;
  touchpoints: Touchpoint[];
  revenueCents: number;
  conversionAt?: Date;
  halfLifeDays?: number;
}): AttributedTouch[] {
  const total = Math.max(0, Math.round(Number(params.revenueCents || 0)));
  if (params.touchpoints.length === 0) {
    return [{ campaign: 'direct', source: 'direct', weight: 1, revenueCents: total }];
  }

  const sorted = [...params.touchpoints].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  const n = sorted.length;
  let weights: number[] = [];

  if (n === 1) {
    weights = [1];
  } else if (params.model === 'first_touch') {
    weights = sorted.map((_, i) => (i === 0 ? 1 : 0));
  } else if (params.model === 'last_touch') {
    weights = sorted.map((_, i) => (i === n - 1 ? 1 : 0));
  } else if (params.model === 'linear') {
    weights = sorted.map(() => 1 / n);
  } else if (params.model === 'time_decay') {
    const convMs = (params.conversionAt ?? sorted[n - 1].occurredAt).getTime();
    const halfLifeMs = Math.max(1, params.halfLifeDays ?? 7) * 86_400_000;
    const raw = sorted.map((tp) => {
      const ageMs = Math.max(0, convMs - tp.occurredAt.getTime());
      return Math.pow(0.5, ageMs / halfLifeMs);
    });
    const sum = raw.reduce((a, b) => a + b, 0) || 1;
    weights = raw.map((w) => w / sum);
  } else {
    // Position-based (40 / 20 / 40)
    if (n === 2) {
      weights = [0.5, 0.5];
    } else {
      const midShare = 0.2 / (n - 2);
      weights = sorted.map((_, i) => (i === 0 || i === n - 1 ? 0.4 : midShare));
    }
  }

  // Largest-remainder integer cent allocation -> exact 100% revenue reconciliation!
  const exactCents = weights.map((w) => w * total);
  const floors = exactCents.map((c) => Math.floor(c));
  let remainder = total - floors.reduce((a, b) => a + b, 0);
  const orderByFrac = exactCents
    .map((c, idx) => ({ idx, frac: c - floors[idx] }))
    .sort((a, b) => b.frac - a.frac);
  for (let i = 0; i < remainder; i++) {
    floors[orderByFrac[i % orderByFrac.length].idx] += 1;
  }

  return sorted.map((tp, idx) => ({
    campaign: tp.campaign || 'direct',
    source: tp.source || 'direct',
    weight: Number(weights[idx].toFixed(6)),
    revenueCents: floors[idx],
  }));
}

export function computeCampaignKpis(params: {
  spendCents: number;
  revenueCents: number;
  leadsCount: number;
  customersCount: number;
}) {
  const spend = Math.max(0, Number(params.spendCents || 0));
  const rev = Math.max(0, Number(params.revenueCents || 0));
  const leads = Math.max(0, Number(params.leadsCount || 0));
  const customers = Math.max(0, Number(params.customersCount || 0));
  return {
    spendCents: spend,
    revenueCents: rev,
    roas: spend > 0 ? Number((rev / spend).toFixed(2)) : null,
    cacCents: customers > 0 ? Math.round(spend / customers) : null,
    cplCents: leads > 0 ? Math.round(spend / leads) : null,
  };
}

export function computeDeltaPercent(current: number, prior: number): number | null {
  if (prior === 0) return current > 0 ? 100 : 0;
  return Number((((current - prior) / prior) * 100).toFixed(1));
}
