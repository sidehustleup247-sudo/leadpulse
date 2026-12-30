export interface ScoringRuleRow {
  id?: string;
  name: string;
  ruleKind: 'attribute' | 'event' | 'decay';
  conditionJson: Record<string, unknown>;
  points: number;
  isActive: boolean;
  priority: number;
}

export interface ScoringContactInput {
  email?: string | null;
  phoneE164?: string | null;
  phoneRaw?: string | null;
  website?: string | null;
  source?: string | null;
  category?: string | null;
  notes?: string | null;
  tags?: string[];
  customFields?: Record<string, unknown>;
  activityTypes?: string[];
  lastActivityAt?: Date | string | null;
}

export interface ScoreBreakdownItem {
  ruleName: string;
  ruleKind: 'attribute' | 'event' | 'decay';
  points: number;
}

export const BASE_LEAD_SCORE = 50;

export const DEFAULT_SCORING_RULES: Array<Omit<ScoringRuleRow, 'id'>> = [
  {
    name: 'Has verified email',
    ruleKind: 'attribute',
    conditionJson: { check: 'has_email' },
    points: 15,
    isActive: true,
    priority: 10,
  },
  {
    name: 'Has valid E.164 phone',
    ruleKind: 'attribute',
    conditionJson: { check: 'has_phone' },
    points: 15,
    isActive: true,
    priority: 20,
  },
  {
    name: 'Has business website',
    ruleKind: 'attribute',
    conditionJson: { check: 'has_website' },
    points: 5,
    isActive: true,
    priority: 30,
  },
  {
    name: 'High-intent timing / budget keywords',
    ruleKind: 'attribute',
    conditionJson: {
      check: 'notes_regex',
      pattern: '(immediate|as soon as possible|ready now|this month|\\$500\\+|\\$1,000\\+|premium|full-scope)',
    },
    points: 15,
    isActive: true,
    priority: 40,
  },
  {
    name: 'Mid-term buying intent keywords',
    ruleKind: 'attribute',
    conditionJson: {
      check: 'notes_regex',
      pattern: '(1–3 months|1-3 months|2–4 weeks|2-4 weeks|standard|mid-tier)',
    },
    points: 8,
    isActive: true,
    priority: 50,
  },
  {
    name: 'Email reply engagement',
    ruleKind: 'event',
    conditionJson: { activityType: 'email_reply' },
    points: 20,
    isActive: true,
    priority: 60,
  },
  {
    name: 'Booked discovery call',
    ruleKind: 'event',
    conditionJson: { activityType: 'call_booked' },
    points: 15,
    isActive: true,
    priority: 70,
  },
  {
    name: '30-day inactivity decay',
    ruleKind: 'decay',
    conditionJson: { inactiveDays: 30 },
    points: -10,
    isActive: true,
    priority: 80,
  },
];

function safeRegexMatch(pattern: unknown, text: string): boolean {
  if (typeof pattern !== 'string' || !pattern || pattern.length > 200) return false;
  try {
    return new RegExp(pattern, 'i').test(text);
  } catch {
    return false;
  }
}

export function evaluateScoringRules(
  contact: ScoringContactInput,
  rules: ScoringRuleRow[],
  now: Date = new Date()
): { score: number; breakdown: ScoreBreakdownItem[] } {
  let score = BASE_LEAD_SCORE;
  const breakdown: ScoreBreakdownItem[] = [];
  const activeRules = rules
    .filter((r) => r.isActive)
    .sort((a, b) => a.priority - b.priority);

  const email = (contact.email || '').trim().toLowerCase();
  const phoneValid = Boolean(contact.phoneE164) || (contact.phoneRaw || '').replace(/\D/g, '').length >= 7;
  const website = (contact.website || '').trim();
  const notes = (contact.notes || '').trim();
  const source = (contact.source || '').trim().toLowerCase();
  const category = (contact.category || '').trim().toLowerCase();
  const tagsLower = (contact.tags || []).map((t) => t.toLowerCase());
  const custom = contact.customFields || {};
  const activityTypes = contact.activityTypes || [];

  for (const rule of activeRules) {
    const cond = rule.conditionJson || {};
    let matched = false;

    if (rule.ruleKind === 'attribute') {
      const check = String(cond.check || '');
      if (check === 'has_email') {
        matched = email.includes('@');
      } else if (check === 'has_phone') {
        matched = phoneValid;
      } else if (check === 'has_website') {
        matched = Boolean(website);
      } else if (check === 'source_equals') {
        matched = source === String(cond.value || '').trim().toLowerCase();
      } else if (check === 'category_equals') {
        matched = category === String(cond.value || '').trim().toLowerCase();
      } else if (check === 'tag_includes') {
        matched = tagsLower.includes(String(cond.value || '').trim().toLowerCase());
      } else if (check === 'custom_field_equals' && typeof cond.fieldKey === 'string') {
        matched = String(custom[cond.fieldKey] ?? '').toLowerCase() === String(cond.value ?? '').toLowerCase();
      } else if (check === 'notes_regex') {
        matched = safeRegexMatch(cond.pattern, notes);
      }
    } else if (rule.ruleKind === 'event') {
      const targetType = String(cond.activityType || '');
      if (targetType) {
        matched = activityTypes.includes(targetType);
      }
    } else if (rule.ruleKind === 'decay') {
      const inactiveDays = Number(cond.inactiveDays ?? 30);
      if (Number.isFinite(inactiveDays) && inactiveDays > 0 && contact.lastActivityAt) {
        const dt = contact.lastActivityAt instanceof Date ? contact.lastActivityAt : new Date(contact.lastActivityAt);
        if (!Number.isNaN(dt.getTime())) {
          const diffDays = (now.getTime() - dt.getTime()) / (1000 * 60 * 60 * 24);
          matched = diffDays >= inactiveDays;
        }
      }
    }

    if (matched) {
      score += rule.points;
      breakdown.push({
        ruleName: rule.name,
        ruleKind: rule.ruleKind,
        points: rule.points,
      });
    }
  }

  return {
    score: Math.max(0, Math.min(100, Math.round(score))),
    breakdown,
  };
}
