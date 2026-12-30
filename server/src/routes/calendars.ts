import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { generateOpaqueToken, sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb, type LeadPulseDb } from '../db/index.js';
import {
  activities,
  availabilityRules,
  bookings,
  calendarConnections,
  calendarHosts,
  calendars,
  contacts,
  dateOverrides,
  forms,
  stripeAccounts,
  users,
  workspaceMemberships,
} from '../db/schema.js';
import { getEnv } from '../env.js';
import { domainEvents } from '../events.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { normalizeEmail, normalizePhoneE164, splitFullName } from '../crm/normalize.js';
import { getStripeAdapter } from '../funnels/stripe-service.js';
import { createRedisRateLimiter, getRedis } from '../redis.js';
import { slugify } from '../validation.js';
import {
  addDaysToDateKey,
  computeAvailableSlots,
  formatDateKey,
  getZonedParts,
  isValidIanaTimezone,
  pickRoundRobinHost,
  type CalendarType,
  type RoundRobinMode,
  type ServiceMenuItem,
} from '../calendars/availability.js';
import {
  decryptOAuthToken,
  encryptOAuthToken,
  getCalendarSyncAdapter,
  type CalendarBusyBlock,
  type CalendarSyncProvider,
} from '../calendars/sync-adapters.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '../../..');

const uuidSchema = z.string().uuid();
const parseUuid = (v: unknown): string | null => {
  const r = uuidSchema.safeParse(v);
  return r.success ? r.data : null;
};

function isPgCode(err: unknown, code: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; cause?: { code?: unknown } };
  return e.code === code || e.cause?.code === code;
}

function escHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeColor(color: string): string {
  return /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : '#2563eb';
}

const serviceMenuItemSchema = z.object({
  id: z.string().trim().min(1).max(60),
  name: z.string().trim().min(1).max(120),
  durationMinutes: z.coerce.number().int().min(5).max(480),
  priceCents: z.coerce.number().int().min(0).max(10_000_000).default(0),
});

const calendarCreateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  slug: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(1000).default(''),
  calendarType: z
    .enum(['personal', 'round_robin', 'collective', 'class_group', 'service_menu'])
    .default('personal'),
  roundRobinMode: z.enum(['equal', 'max_availability']).default('equal'),
  timezone: z
    .string()
    .trim()
    .default('America/New_York')
    .refine(isValidIanaTimezone, 'Invalid IANA timezone'),
  durationMinutes: z.coerce.number().int().min(5).max(480).default(30),
  slotIncrementMinutes: z.coerce.number().int().min(5).max(240).default(30),
  bufferBeforeMinutes: z.coerce.number().int().min(0).max(180).default(0),
  bufferAfterMinutes: z.coerce.number().int().min(0).max(180).default(0),
  minNoticeMinutes: z.coerce.number().int().min(0).max(43200).default(60),
  bookingHorizonDays: z.coerce.number().int().min(1).max(365).default(60),
  dailyCap: z.coerce.number().int().min(1).max(500).nullable().optional(),
  capacity: z.coerce.number().int().min(1).max(500).default(1),
  serviceMenu: z.array(serviceMenuItemSchema).max(30).default([]),
  intakeFormId: z.string().uuid().nullable().optional(),
  depositAmountCents: z.coerce.number().int().min(0).max(10_000_000).default(0),
  depositCurrency: z.string().trim().length(3).default('USD'),
  autoConference: z.enum(['none', 'google_meet', 'teams']).default('none'),
  color: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{3,8}$/)
    .default('#2563eb'),
  isActive: z.boolean().default(true),
  defaultRules: z.boolean().optional().default(true),
});

const calendarUpdateSchema = calendarCreateSchema.partial();

const hostsUpdateSchema = z.object({
  hosts: z
    .array(
      z.object({
        userId: z.string().uuid(),
        displayName: z.string().trim().max(120).default(''),
        weight: z.coerce.number().int().min(1).max(100).default(1),
        priority: z.coerce.number().int().min(0).max(100).default(0),
      })
    )
    .min(1)
    .max(50),
});

const rulesUpdateSchema = z.object({
  hostUserId: z.string().uuid().nullable().optional(),
  rules: z
    .array(
      z.object({
        dayOfWeek: z.coerce.number().int().min(0).max(6),
        startTime: z.string().regex(/^\d{2}:\d{2}$/),
        endTime: z.string().regex(/^\d{2}:\d{2}$/),
        isActive: z.boolean().default(true),
      })
    )
    .max(70),
});

const overrideCreateSchema = z.object({
  hostUserId: z.string().uuid().nullable().optional(),
  overrideDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  isUnavailable: z.boolean().default(true),
  startTime: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .nullable()
    .optional(),
  endTime: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .nullable()
    .optional(),
  reason: z.string().trim().max(240).default(''),
});

const publicBookSchema = z.object({
  startsAt: z.string().datetime(),
  visitorTimezone: z
    .string()
    .trim()
    .default('UTC')
    .refine(isValidIanaTimezone, 'Invalid visitor timezone'),
  visitorName: z.string().trim().min(1, 'Name is required').max(160),
  visitorEmail: z.string().trim().email('Valid email is required').max(200),
  visitorPhone: z.string().trim().max(40).default(''),
  serviceId: z.string().trim().max(60).nullable().optional(),
  intakeAnswers: z.record(z.unknown()).default({}),
  notes: z.string().trim().max(1000).default(''),
});

const rescheduleSchema = z.object({
  startsAt: z.string().datetime(),
  visitorTimezone: z.string().trim().optional(),
});

const cancelSchema = z.object({
  reason: z.string().trim().max(500).default('Cancelled by visitor'),
});

const bookingStatusUpdateSchema = z.object({
  status: z.enum(['confirmed', 'cancelled', 'no_show']),
  reason: z.string().trim().max(500).optional(),
});

async function getValidAccessToken(
  tx: LeadPulseDb,
  conn: typeof calendarConnections.$inferSelect
): Promise<string | null> {
  const provider = conn.provider as CalendarSyncProvider;
  const adapter = getCalendarSyncAdapter(provider);
  const accessToken = decryptOAuthToken(conn.accessTokenEncrypted);
  const refreshToken = decryptOAuthToken(conn.refreshTokenEncrypted);

  const isExpired = conn.expiresAt ? conn.expiresAt.getTime() <= Date.now() + 60_000 : false;
  if (accessToken && !isExpired) {
    return accessToken;
  }
  if (!refreshToken) return accessToken;

  const refreshed = await adapter.refreshAccessToken(refreshToken);
  await tx
    .update(calendarConnections)
    .set({
      accessTokenEncrypted: encryptOAuthToken(refreshed.accessToken),
      expiresAt: refreshed.expiresAt,
      status: 'active',
      updatedAt: new Date(),
    })
    .where(eq(calendarConnections.id, conn.id));
  return refreshed.accessToken;
}

async function loadExternalBusyBlocks(
  tx: LeadPulseDb,
  workspaceId: string,
  hostUserIds: string[],
  timeMin: Date,
  timeMax: Date
): Promise<Array<{ hostUserId: string; startsAt: Date; endsAt: Date }>> {
  if (hostUserIds.length === 0) return [];
  const conns = await tx
    .select()
    .from(calendarConnections)
    .where(
      and(
        eq(calendarConnections.workspaceId, workspaceId),
        inArray(calendarConnections.userId, hostUserIds),
        eq(calendarConnections.status, 'active')
      )
    );

  const result: Array<{ hostUserId: string; startsAt: Date; endsAt: Date }> = [];
  for (const conn of conns) {
    try {
      const token = await getValidAccessToken(tx, conn);
      if (!token) continue;
      const adapter = getCalendarSyncAdapter(conn.provider as CalendarSyncProvider);
      const blocks: CalendarBusyBlock[] = await adapter.getBusyBlocks({
        accessToken: token,
        externalCalendarId: conn.externalCalendarId,
        timeMin,
        timeMax,
      });
      for (const b of blocks) {
        result.push({ hostUserId: conn.userId, startsAt: b.startsAt, endsAt: b.endsAt });
      }
    } catch (err) {
      console.warn(`[calendars] external busy sync skipped for conn ${conn.id}:`, (err as Error).message);
    }
  }
  return result;
}

async function resolveActiveCalendarBySlug(slug: string) {
  const sysDb = getSystemDb();
  const [cal] = await sysDb
    .select()
    .from(calendars)
    .where(
      and(
        sql`lower(${calendars.slug}) = lower(${slug})`,
        eq(calendars.isActive, true),
        isNull(calendars.deletedAt)
      )
    )
    .limit(1);
  if (!cal) return null;

  const [member] = await sysDb
    .select({ userId: workspaceMemberships.userId })
    .from(workspaceMemberships)
    .where(eq(workspaceMemberships.workspaceId, cal.workspaceId))
    .orderBy(asc(workspaceMemberships.createdAt))
    .limit(1);
  if (!member) return null;
  return { calendar: cal, actorUserId: member.userId };
}

function extractFormFields(formRow: typeof forms.$inferSelect | null) {
  if (!formRow) return [];
  const raw = (formRow.draftSchemaJson || {}) as { fields?: Array<Record<string, unknown>> };
  const fields = Array.isArray(raw.fields) ? raw.fields : [];
  return fields
    .filter((f) => f && f.type !== 'hidden' && f.type !== 'signature' && f.type !== 'file')
    .slice(0, 12)
    .map((f) => ({
      key: String(f.key || f.id || 'field'),
      label: String(f.label || f.key || 'Question'),
      type: String(f.type || 'short_text'),
      required: Boolean(f.required),
      options: Array.isArray(f.options)
        ? f.options.map((o) => (typeof o === 'string' ? o : String((o as any)?.label || (o as any)?.value || '')))
        : [],
    }));
}

async function upsertBookingContact(
  tx: LeadPulseDb,
  workspaceId: string,
  input: { name: string; email: string; phone: string; timezone: string; category: string }
): Promise<string> {
  const normEmail = normalizeEmail(input.email);
  const normPhone = input.phone ? normalizePhoneE164(input.phone) : null;
  const { firstName, lastName } = splitFullName(input.name);

  if (normEmail) {
    const [existing] = await tx
      .select({ id: contacts.id })
      .from(contacts)
      .where(
        and(
          eq(contacts.workspaceId, workspaceId),
          sql`lower(${contacts.email}) = lower(${normEmail})`,
          isNull(contacts.deletedAt)
        )
      )
      .limit(1);
    if (existing) {
      await tx
        .update(contacts)
        .set({ lastActivityAt: new Date(), updatedAt: new Date() })
        .where(eq(contacts.id, existing.id));
      return existing.id;
    }
  }

  const [created] = await tx
    .insert(contacts)
    .values({
      workspaceId,
      firstName,
      lastName,
      fullName: input.name,
      email: normEmail,
      phoneRaw: input.phone,
      phoneE164: normPhone,
      timezone: isValidIanaTimezone(input.timezone) ? input.timezone : 'UTC',
      source: 'Booking Calendar',
      category: input.category || 'Appointment',
      status: 'New',
      lastActivityAt: new Date(),
    })
    .returning({ id: contacts.id });
  return created.id;
}

function renderPublicBookingPageHtml(cal: typeof calendars.$inferSelect): string {
  const color = safeColor(cal.color);
  const safeName = escHtml(cal.name);
  const safeDesc = escHtml(cal.description || 'Choose a time that works best for you.');
  const safeSlugAttr = escHtml(cal.slug);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Book — ${safeName}</title>
  <style>
    :root { --accent: ${color}; --bg: #f8fafc; --surface: #fff; --border: #e2e8f0; --text: #0f172a; --muted: #475569; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; padding: 24px 16px; }
    .book-shell { max-width: 860px; margin: 0 auto; background: var(--surface); border: 1px solid var(--border); border-radius: 16px; box-shadow: 0 4px 20px rgba(15,23,42,.06); overflow: hidden; display: grid; grid-template-columns: 300px 1fr; }
    @media (max-width: 720px) { .book-shell { grid-template-columns: 1fr; } }
    .book-aside { padding: 24px; background: #f1f5f9; border-right: 1px solid var(--border); }
    .book-main { padding: 24px; }
    .pill { display: inline-block; font-size: 12px; font-weight: 700; padding: 3px 10px; border-radius: 999px; background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent); margin-bottom: 10px; }
    h1 { margin: 0 0 8px; font-size: 1.35rem; letter-spacing: -.02em; }
    .muted { color: var(--muted); font-size: 0.9rem; }
    label { display: block; font-size: 0.8rem; font-weight: 600; color: var(--muted); margin-bottom: 4px; }
    input, select, textarea { width: 100%; padding: 9px 11px; border: 1px solid var(--border); border-radius: 8px; font-size: 0.92rem; font-family: inherit; margin-bottom: 10px; background: #fff; }
    .slot-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)); gap: 8px; margin: 10px 0 16px; max-height: 240px; overflow-y: auto; }
    .slot-btn { padding: 9px 8px; border: 1px solid var(--accent); background: #fff; color: var(--accent); border-radius: 8px; font-weight: 600; font-size: 0.86rem; cursor: pointer; }
    .slot-btn:hover, .slot-btn.active { background: var(--accent); color: #fff; }
    .slot-btn small { display: block; font-weight: 500; font-size: 0.7rem; opacity: .85; }
    .btn-primary { width: 100%; padding: 11px 16px; background: var(--accent); color: #fff; border: 0; border-radius: 9px; font-size: 0.95rem; font-weight: 700; cursor: pointer; }
    .btn-primary:disabled { opacity: .55; cursor: not-allowed; }
    .err { background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; padding: 10px; border-radius: 8px; font-size: 0.86rem; margin-bottom: 12px; display: none; }
    .ok-card { text-align: left; background: #ecfdf5; border: 1px solid #a7f3d0; padding: 18px; border-radius: 12px; }
    .ok-card h2 { margin: 0 0 8px; color: #065f46; font-size: 1.2rem; }
    .hidden { display: none; }
    a { color: var(--accent); }
  </style>
</head>
<body data-slug="${safeSlugAttr}">
  <div class="book-shell">
    <aside class="book-aside">
      <div class="pill" id="cal-type-pill">${escHtml(cal.calendarType.replace('_', ' '))}</div>
      <h1>${safeName}</h1>
      <p class="muted">${safeDesc}</p>
      <div class="muted" style="margin-top:16px;font-size:0.84rem;" id="cal-meta">
        <div><strong>Duration:</strong> <span id="meta-duration">${cal.durationMinutes} min</span></div>
        <div><strong>Calendar TZ:</strong> ${escHtml(cal.timezone)}</div>
        ${cal.depositAmountCents > 0 ? `<div><strong>Deposit:</strong> $${(cal.depositAmountCents / 100).toFixed(2)} ${escHtml(cal.depositCurrency)}</div>` : ''}
      </div>
    </aside>
    <main class="book-main">
      <div id="err-box" class="err"></div>
      <div id="booking-flow">
        <div id="service-wrap" class="hidden">
          <label for="service-select">Select Service</label>
          <select id="service-select"></select>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div>
            <label for="date-input">Date</label>
            <input type="date" id="date-input" />
          </div>
          <div>
            <label for="tz-select">Your Timezone</label>
            <input type="text" id="tz-select" list="tz-list" />
            <datalist id="tz-list">
              <option value="America/New_York"></option>
              <option value="America/Chicago"></option>
              <option value="America/Denver"></option>
              <option value="America/Los_Angeles"></option>
              <option value="Europe/London"></option>
              <option value="Europe/Berlin"></option>
              <option value="Asia/Kolkata"></option>
              <option value="Asia/Singapore"></option>
              <option value="Australia/Sydney"></option>
              <option value="UTC"></option>
            </datalist>
          </div>
        </div>
        <label>Available Times</label>
        <div id="slots-box" class="slot-grid"><div class="muted">Loading slots...</div></div>

        <form id="book-form" class="hidden">
          <div style="font-size:0.86rem;font-weight:700;margin:6px 0 10px;" id="selected-summary"></div>
          <label for="v-name">Full Name *</label>
          <input id="v-name" required placeholder="Alex Rivera" />
          <label for="v-email">Email *</label>
          <input id="v-email" type="email" required placeholder="alex@example.com" />
          <label for="v-phone">Phone (optional)</label>
          <input id="v-phone" type="tel" placeholder="+1 (555) 123-4567" />
          <div id="intake-fields"></div>
          <label for="v-notes">Notes</label>
          <textarea id="v-notes" rows="2" placeholder="Anything we should prepare?"></textarea>
          <button type="submit" class="btn-primary" id="submit-btn">Confirm Booking</button>
        </form>
      </div>
      <div id="confirm-box" class="ok-card hidden"></div>
    </main>
  </div>
  <script src="/book-page.js" defer></script>
</body>
</html>`;
}

function renderManageBookingPageHtml(rawToken: string): string {
  const safeTokenAttr = escHtml(rawToken);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Manage Booking — LeadPulse</title>
  <style>
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; background:#f8fafc; color:#0f172a; padding:32px 16px; }
    .card { max-width:560px; margin:0 auto; background:#fff; border:1px solid #e2e8f0; border-radius:14px; padding:24px; box-shadow:0 4px 16px rgba(15,23,42,.05); }
    h1 { margin:0 0 8px; font-size:1.3rem; }
    .muted { color:#475569; font-size:.9rem; }
    .btn { padding:9px 14px; border-radius:8px; font-weight:600; border:1px solid #cbd5e1; background:#fff; cursor:pointer; }
    .btn-primary { background:#2563eb; border-color:#2563eb; color:#fff; }
    .btn-danger { background:#dc2626; border-color:#dc2626; color:#fff; }
    input { padding:8px 10px; border:1px solid #cbd5e1; border-radius:8px; width:100%; margin:4px 0 10px; }
    .slots { display:flex; flex-wrap:wrap; gap:6px; margin:8px 0 12px; }
    .slot { padding:6px 10px; border:1px solid #2563eb; color:#2563eb; background:#fff; border-radius:6px; cursor:pointer; font-weight:600; }
    .slot.active { background:#2563eb; color:#fff; }
    .msg { padding:10px; border-radius:8px; margin-bottom:10px; font-size:.88rem; }
    .err { background:#fef2f2; color:#991b1b; border:1px solid #fecaca; }
    .ok { background:#ecfdf5; color:#065f46; border:1px solid #a7f3d0; }
  </style>
</head>
<body data-token="${safeTokenAttr}">
  <div class="card">
    <h1>Manage Your Appointment</h1>
    <div id="status-msg"></div>
    <div id="details" class="muted">Loading booking...</div>
    <div id="actions" style="display:none;margin-top:16px;border-top:1px solid #e2e8f0;padding-top:14px;">
      <label style="font-size:.82rem;font-weight:600;">Reschedule to another date</label>
      <input type="date" id="resched-date" />
      <div id="resched-slots" class="slots"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">
        <button type="button" id="btn-reschedule" class="btn btn-primary" disabled>Reschedule Booking</button>
        <button type="button" id="btn-cancel" class="btn btn-danger">Cancel Booking</button>
      </div>
    </div>
  </div>
  <script src="/book-manage.js" defer></script>
</body>
</html>`;
}

// ==========================================
// PUBLIC ROUTER (mounts BEFORE createCrmRouter()!)
// ==========================================
export function createCalendarsPublicRouter() {
  const router = Router();
  const bookLimit = createRedisRateLimiter({
    keyPrefix: 'public_booking',
    limit: 60,
    windowSeconds: 60,
  });

  // Public booking page & widget scripts (zero inline scripts for strict Helmet CSP)
  for (const asset of ['book-widget.js', 'book-page.js', 'book-manage.js']) {
    router.get(`/${asset}`, (_req: Request, res: Response) => {
      const filePath = path.join(FRONTEND_ROOT, asset);
      if (!fs.existsSync(filePath)) {
        res.status(404).send(`// ${asset} not found`);
        return;
      }
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.sendFile(filePath);
    });
  }

  // Self-serve manage page (MUST come before /book/:slug)
  router.get('/book/manage/:token', (_req: Request, res: Response) => {
    const token = String(_req.params.token || '');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(renderManageBookingPageHtml(token));
  });

  // Standalone public booking page
  router.get('/book/:slug', async (req: Request, res: Response, next) => {
    try {
      const slug = String(req.params.slug || '');
      const resolved = await resolveActiveCalendarBySlug(slug);
      if (!resolved) {
        res.status(404).send('<h1>Booking calendar not found</h1>');
        return;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(renderPublicBookingPageHtml(resolved.calendar));
    } catch (err) {
      next(err);
    }
  });

  // Public calendar metadata + intake form fields
  router.get('/api/public/calendars/:slug', bookLimit, async (req: Request, res: Response, next) => {
    try {
      const resolved = await resolveActiveCalendarBySlug(String(req.params.slug || ''));
      if (!resolved) {
        res.status(404).json({ error: 'Calendar not found.' });
        return;
      }
      const { calendar: cal, actorUserId } = resolved;

      const payload = await withTenantDb(
        { userId: actorUserId, workspaceId: cal.workspaceId },
        async (tx) => {
          const hostRows = await tx
            .select({
              displayName: calendarHosts.displayName,
            })
            .from(calendarHosts)
            .where(eq(calendarHosts.calendarId, cal.id))
            .orderBy(asc(calendarHosts.priority));

          let intakeFields: ReturnType<typeof extractFormFields> = [];
          if (cal.intakeFormId) {
            const [formRow] = await tx
              .select()
              .from(forms)
              .where(and(eq(forms.id, cal.intakeFormId), isNull(forms.deletedAt)))
              .limit(1);
            intakeFields = extractFormFields(formRow ?? null);
          }

          return {
            calendar: {
              id: cal.id,
              slug: cal.slug,
              name: cal.name,
              description: cal.description,
              calendarType: cal.calendarType,
              timezone: cal.timezone,
              durationMinutes: cal.durationMinutes,
              slotIncrementMinutes: cal.slotIncrementMinutes,
              capacity: cal.capacity,
              serviceMenu: cal.serviceMenuJson,
              depositAmountCents: cal.depositAmountCents,
              depositCurrency: cal.depositCurrency,
              color: cal.color,
              autoConference: cal.autoConference,
            },
            hosts: hostRows,
            intakeFields,
          };
        }
      );

      res.json(payload);
    } catch (err) {
      next(err);
    }
  });

  // Public availability slots solver
  router.get('/api/public/calendars/:slug/slots', bookLimit, async (req: Request, res: Response, next) => {
    try {
      const resolved = await resolveActiveCalendarBySlug(String(req.params.slug || ''));
      if (!resolved) {
        res.status(404).json({ error: 'Calendar not found.' });
        return;
      }
      const { calendar: cal, actorUserId } = resolved;
      const dateStr = String(req.query.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        res.status(400).json({ error: 'Query param "date" must be YYYY-MM-DD.' });
        return;
      }
      const tzParam = String(req.query.tz || cal.timezone);
      const visitorTimezone = isValidIanaTimezone(tzParam) ? tzParam : cal.timezone;
      const serviceId = typeof req.query.serviceId === 'string' ? req.query.serviceId : null;
      const matchVisitorDate = req.query.matchVisitorDate !== 'false';

      const windowStart = new Date(`${addDaysToDateKey(dateStr, -2)}T00:00:00Z`);
      const windowEnd = new Date(`${addDaysToDateKey(dateStr, 3)}T00:00:00Z`);

      const slots = await withTenantDb(
        { userId: actorUserId, workspaceId: cal.workspaceId },
        async (tx) => {
          const hostRows = await tx.select().from(calendarHosts).where(eq(calendarHosts.calendarId, cal.id));
          const ruleRows = await tx.select().from(availabilityRules).where(eq(availabilityRules.calendarId, cal.id));
          const overrideRows = await tx.select().from(dateOverrides).where(eq(dateOverrides.calendarId, cal.id));

          const hostUserIds = hostRows.map((h) => h.userId);
          const bookingQuery =
            hostUserIds.length > 0
              ? tx
                  .select({
                    calendarId: bookings.calendarId,
                    hostUserId: bookings.hostUserId,
                    startsAt: bookings.startsAt,
                    endsAt: bookings.endsAt,
                    status: bookings.status,
                    enforceExclusive: bookings.enforceExclusive,
                  })
                  .from(bookings)
                  .where(
                    and(
                      eq(bookings.workspaceId, cal.workspaceId),
                      eq(bookings.status, 'confirmed'),
                      lt(bookings.startsAt, windowEnd),
                      gt(bookings.endsAt, windowStart)
                    )
                  )
              : Promise.resolve([]);

          const existingBookingRows = await bookingQuery;
          const externalBusy = await loadExternalBusyBlocks(
            tx,
            cal.workspaceId,
            hostUserIds,
            windowStart,
            windowEnd
          );

          return computeAvailableSlots({
            calendar: {
              id: cal.id,
              calendarType: cal.calendarType as CalendarType,
              roundRobinMode: cal.roundRobinMode as RoundRobinMode,
              timezone: cal.timezone,
              durationMinutes: cal.durationMinutes,
              slotIncrementMinutes: cal.slotIncrementMinutes,
              bufferBeforeMinutes: cal.bufferBeforeMinutes,
              bufferAfterMinutes: cal.bufferAfterMinutes,
              minNoticeMinutes: cal.minNoticeMinutes,
              bookingHorizonDays: cal.bookingHorizonDays,
              dailyCap: cal.dailyCap,
              capacity: cal.capacity,
              serviceMenu: cal.serviceMenuJson as ServiceMenuItem[],
            },
            hosts: hostRows.map((h) => ({
              userId: h.userId,
              displayName: h.displayName,
              weight: h.weight,
              priority: h.priority,
              lastAssignedAt: h.lastAssignedAt,
            })),
            rules: ruleRows,
            overrides: overrideRows.map((o) => ({
              hostUserId: o.hostUserId,
              overrideDate: String(o.overrideDate),
              isUnavailable: o.isUnavailable,
              startTime: o.startTime,
              endTime: o.endTime,
              reason: o.reason,
            })),
            existingBookings: existingBookingRows.map((b) => ({
              calendarId: b.calendarId,
              hostUserId: b.hostUserId,
              startsAt: b.startsAt,
              endsAt: b.endsAt,
              status: b.status,
              enforceExclusive: b.enforceExclusive,
            })),
            externalBusy,
            targetDate: dateStr,
            visitorTimezone,
            serviceId,
            matchVisitorDate,
          });
        }
      );

      res.json({ date: dateStr, visitorTimezone, calendarTimezone: cal.timezone, slots });
    } catch (err) {
      next(err);
    }
  });

  // Public booking creation (GiST anti-double-booking + class/group advisory lock + Stripe deposit + OAuth event push!)
  router.post('/api/public/calendars/:slug/book', bookLimit, async (req: Request, res: Response, next) => {
    try {
      const parsed = publicBookSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid booking input.' });
        return;
      }
      const resolved = await resolveActiveCalendarBySlug(String(req.params.slug || ''));
      if (!resolved) {
        res.status(404).json({ error: 'Calendar not found.' });
        return;
      }
      const { calendar: cal, actorUserId } = resolved;
      const d = parsed.data;
      const startsAt = new Date(d.startsAt);

      let durationMinutes = cal.durationMinutes;
      let effectiveDepositCents = cal.depositAmountCents;
      if (cal.calendarType === 'service_menu' && d.serviceId) {
        const svc = (cal.serviceMenuJson as ServiceMenuItem[]).find((s) => s.id === d.serviceId);
        if (!svc) {
          res.status(400).json({ error: 'Selected service not found.' });
          return;
        }
        durationMinutes = svc.durationMinutes;
        if (svc.priceCents > 0) effectiveDepositCents = svc.priceCents;
      }
      const endsAt = new Date(startsAt.getTime() + durationMinutes * 60_000);

      const calStartParts = getZonedParts(startsAt, cal.timezone);
      const targetCalDate = formatDateKey(calStartParts.year, calStartParts.month, calStartParts.day);
      const windowStart = new Date(startsAt.getTime() - 24 * 3_600_000);
      const windowEnd = new Date(endsAt.getTime() + 24 * 3_600_000);
      const rawManageToken = generateOpaqueToken(24);
      const manageTokenHash = sha256Hex(rawManageToken);

      const outcome = await withTenantDb(
        { userId: actorUserId, workspaceId: cal.workspaceId },
        async (tx) => {
          const hostRows = await tx.select().from(calendarHosts).where(eq(calendarHosts.calendarId, cal.id));
          const ruleRows = await tx.select().from(availabilityRules).where(eq(availabilityRules.calendarId, cal.id));
          const overrideRows = await tx.select().from(dateOverrides).where(eq(dateOverrides.calendarId, cal.id));
          const hostUserIds = hostRows.map((h) => h.userId);

          // For class_group: advisory lock per (calendarId, slotStart) for strict capacity check
          if (cal.calendarType === 'class_group') {
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock(hashtext(${`calclass:${cal.id}:${startsAt.toISOString()}`}))`
            );
          }

          // For collective with multiple hosts: lock all host IDs deterministically
          if (cal.calendarType === 'collective' && hostUserIds.length > 1) {
            const sortedHostIds = [...hostUserIds].sort();
            for (const hId of sortedHostIds) {
              await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`calhost:${hId}`}))`);
            }
          }

          const existingBookingRows = await tx
            .select({
              calendarId: bookings.calendarId,
              hostUserId: bookings.hostUserId,
              startsAt: bookings.startsAt,
              endsAt: bookings.endsAt,
              status: bookings.status,
              enforceExclusive: bookings.enforceExclusive,
            })
            .from(bookings)
            .where(
              and(
                eq(bookings.workspaceId, cal.workspaceId),
                eq(bookings.status, 'confirmed'),
                lt(bookings.startsAt, windowEnd),
                gt(bookings.endsAt, windowStart)
              )
            );

          // External busy blocks checked strictly outside lock if desired; keeping concise here
          const externalBusy = await loadExternalBusyBlocks(
            tx,
            cal.workspaceId,
            hostUserIds,
            windowStart,
            windowEnd
          );

          const matchingSlots = computeAvailableSlots({
            calendar: {
              id: cal.id,
              calendarType: cal.calendarType as CalendarType,
              roundRobinMode: cal.roundRobinMode as RoundRobinMode,
              timezone: cal.timezone,
              durationMinutes: cal.durationMinutes,
              slotIncrementMinutes: cal.slotIncrementMinutes,
              bufferBeforeMinutes: cal.bufferBeforeMinutes,
              bufferAfterMinutes: cal.bufferAfterMinutes,
              minNoticeMinutes: cal.minNoticeMinutes,
              bookingHorizonDays: cal.bookingHorizonDays,
              dailyCap: cal.dailyCap,
              capacity: cal.capacity,
              serviceMenu: cal.serviceMenuJson as ServiceMenuItem[],
            },
            hosts: hostRows.map((h) => ({
              userId: h.userId,
              displayName: h.displayName,
              weight: h.weight,
              priority: h.priority,
              lastAssignedAt: h.lastAssignedAt,
            })),
            rules: ruleRows,
            overrides: overrideRows.map((o) => ({
              hostUserId: o.hostUserId,
              overrideDate: String(o.overrideDate),
              isUnavailable: o.isUnavailable,
              startTime: o.startTime,
              endTime: o.endTime,
              reason: o.reason,
            })),
            existingBookings: existingBookingRows.map((b) => ({
              calendarId: b.calendarId,
              hostUserId: b.hostUserId,
              startsAt: b.startsAt,
              endsAt: b.endsAt,
              status: b.status,
              enforceExclusive: b.enforceExclusive,
            })),
            externalBusy,
            targetDate: targetCalDate,
            visitorTimezone: d.visitorTimezone,
            serviceId: d.serviceId ?? null,
            matchVisitorDate: false,
          });

          const slot = matchingSlots.find((s) => new Date(s.startsAt).getTime() === startsAt.getTime());

          let assignedHostId: string | null = hostUserIds[0] ?? actorUserId;
          if (cal.calendarType === 'class_group') {
            const overlapping = await tx
              .select({ cnt: sql<number>`count(*)::int` })
              .from(bookings)
              .where(
                and(
                  eq(bookings.calendarId, cal.id),
                  eq(bookings.status, 'confirmed'),
                  lt(bookings.startsAt, endsAt),
                  gt(bookings.endsAt, startsAt)
                )
              );
            const usedSeats = overlapping[0]?.cnt ?? 0;
            if (usedSeats >= cal.capacity) {
              return { conflict: 'This class time slot is already at full capacity.' as const };
            }
          } else {
            // Note: do NOT reject solely on snapshot if caller races — rely on GiST exclusion for exclusive double-booking!
            if (slot && cal.calendarType === 'round_robin') {
              const dayCounts = new Map<string, number>();
              for (const b of existingBookingRows) {
                if (!b.hostUserId) continue;
                const p = getZonedParts(b.startsAt, cal.timezone);
                if (formatDateKey(p.year, p.month, p.day) === targetCalDate) {
                  dayCounts.set(b.hostUserId, (dayCounts.get(b.hostUserId) ?? 0) + 1);
                }
              }
              assignedHostId =
                pickRoundRobinHost(
                  hostRows.map((h) => ({
                    userId: h.userId,
                    weight: h.weight,
                    priority: h.priority,
                    lastAssignedAt: h.lastAssignedAt,
                  })),
                  slot.availableHostIds,
                  cal.roundRobinMode as RoundRobinMode,
                  dayCounts
                ) ?? assignedHostId;
            } else if (cal.calendarType === 'collective' && hostUserIds.length > 1) {
              // Ensure no secondary host has an overlapping confirmed booking
              const secConflict = existingBookingRows.some(
                (b) =>
                  b.enforceExclusive &&
                  b.hostUserId &&
                  hostUserIds.includes(b.hostUserId) &&
                  b.startsAt.getTime() < endsAt.getTime() &&
                  b.endsAt.getTime() > startsAt.getTime()
              );
              if (secConflict) {
                return { conflict: 'One or more collective hosts are unavailable at that time.' as const };
              }
            }
          }

          if (!slot && cal.calendarType !== 'class_group') {
            // Distinguish outside-availability vs true slot conflict cleanly
            const overlapOnAssigned = existingBookingRows.some(
              (b) =>
                b.enforceExclusive &&
                b.hostUserId === assignedHostId &&
                b.startsAt.getTime() < endsAt.getTime() &&
                b.endsAt.getTime() > startsAt.getTime()
            );
            if (overlapOnAssigned) {
              return { conflict: 'That time slot has just been booked. Please pick another time.' as const };
            }
            return { unavailable: 'That time slot is not available based on calendar hours, notice, or buffers.' as const };
          }

          const contactId = await upsertBookingContact(tx, cal.workspaceId, {
            name: d.visitorName,
            email: d.visitorEmail,
            phone: d.visitorPhone,
            timezone: d.visitorTimezone,
            category: cal.name,
          });

          // Optional Stripe deposit PaymentIntent
          let depositStatus: 'none' | 'pending' = 'none';
          let depositPaymentIntentId: string | null = null;
          let depositClientSecret: string | null = null;
          if (effectiveDepositCents > 0) {
            const [sa] = await tx
              .select()
              .from(stripeAccounts)
              .where(eq(stripeAccounts.workspaceId, cal.workspaceId))
              .limit(1);
            const stripeAdapter = getStripeAdapter();
            const customer = await stripeAdapter.createCustomer({
              email: d.visitorEmail,
              name: d.visitorName,
              stripeAccountId: sa?.stripeAccountId,
              metadata: { workspaceId: cal.workspaceId, calendarId: cal.id },
            });
            const pi = await stripeAdapter.createInitialPaymentIntent({
              amountCents: effectiveDepositCents,
              currency: cal.depositCurrency.toLowerCase(),
              customerId: customer.id,
              automaticTaxEnabled: false,
              idempotencyKey: `booking-deposit:${cal.id}:${manageTokenHash.slice(0, 16)}`,
              stripeAccountId: sa?.stripeAccountId,
              metadata: {
                workspaceId: cal.workspaceId,
                calendarId: cal.id,
                visitorEmail: d.visitorEmail,
              },
            });
            depositStatus = 'pending';
            depositPaymentIntentId = pi.id;
            depositClientSecret = pi.clientSecret;
          }

          const [created] = await tx
            .insert(bookings)
            .values({
              workspaceId: cal.workspaceId,
              calendarId: cal.id,
              hostUserId: assignedHostId,
              contactId,
              serviceId: d.serviceId ?? null,
              startsAt,
              endsAt,
              visitorTimezone: d.visitorTimezone,
              visitorName: d.visitorName,
              visitorEmail: normalizeEmail(d.visitorEmail),
              visitorPhone: normalizePhoneE164(d.visitorPhone) || d.visitorPhone,
              intakeAnswersJson: d.intakeAnswers,
              status: 'confirmed',
              enforceExclusive: cal.calendarType !== 'class_group',
              manageTokenHash,
              depositStatus,
              depositPaymentIntentId,
              notes: d.notes,
            })
            .returning();

          if (cal.calendarType === 'round_robin' && assignedHostId) {
            await tx
              .update(calendarHosts)
              .set({ lastAssignedAt: new Date() })
              .where(
                and(
                  eq(calendarHosts.calendarId, cal.id),
                  eq(calendarHosts.userId, assignedHostId)
                )
              );
          }

          // Optional 2-way external calendar push + Meet/Teams conference link
          let conferenceUrl: string | null = null;
          let externalEventId: string | null = null;
          if (assignedHostId) {
            const preferredProvider: CalendarSyncProvider | null =
              cal.autoConference === 'teams'
                ? 'microsoft'
                : cal.autoConference === 'google_meet'
                ? 'google'
                : null;
            const conns = await tx
              .select()
              .from(calendarConnections)
              .where(
                and(
                  eq(calendarConnections.workspaceId, cal.workspaceId),
                  eq(calendarConnections.userId, assignedHostId),
                  eq(calendarConnections.status, 'active')
                )
              );
            const conn =
              (preferredProvider && conns.find((c) => c.provider === preferredProvider)) ||
              conns[0] ||
              null;
            if (conn) {
              try {
                const token = await getValidAccessToken(tx, conn);
                if (token) {
                  const adapter = getCalendarSyncAdapter(conn.provider as CalendarSyncProvider);
                  const ev = await adapter.createEvent({
                    accessToken: token,
                    externalCalendarId: conn.externalCalendarId,
                    summary: `${cal.name} — ${d.visitorName}`,
                    description: d.notes || `Booked via LeadPulse (${d.visitorEmail})`,
                    startsAt,
                    endsAt,
                    attendeeEmail: d.visitorEmail,
                    attendeeName: d.visitorName,
                    createConference: cal.autoConference !== 'none',
                  });
                  externalEventId = ev.externalEventId || null;
                  conferenceUrl = ev.conferenceUrl || null;
                  await tx
                    .update(bookings)
                    .set({ externalEventId, conferenceUrl, updatedAt: new Date() })
                    .where(eq(bookings.id, created.id));
                }
              } catch (err) {
                console.warn('[calendars] external event push skipped:', (err as Error).message);
              }
            }
          }

          await tx.insert(activities).values({
            workspaceId: cal.workspaceId,
            contactId,
            actorUserId: assignedHostId || actorUserId,
            activityType: 'call_booked',
            summary: `Booked "${cal.name}" for ${startsAt.toISOString()}${conferenceUrl ? ` (${conferenceUrl})` : ''}`,
            payloadJson: {
              bookingId: created.id,
              calendarId: cal.id,
              startsAt: startsAt.toISOString(),
              endsAt: endsAt.toISOString(),
              conferenceUrl,
              intakeAnswers: d.intakeAnswers,
            },
          });

          return {
            booking: {
              ...created,
              conferenceUrl,
              externalEventId,
              depositClientSecret,
            },
            contactId,
          };
        }
      );

      if ('conflict' in outcome) {
        res.status(409).json({ error: outcome.conflict });
        return;
      }
      if ('unavailable' in outcome) {
        res.status(400).json({ error: outcome.unavailable });
        return;
      }

      await domainEvents.emit({
        type: 'booking.created',
        workspaceId: cal.workspaceId,
        actorUserId: outcome.booking.hostUserId || actorUserId,
        entityType: 'booking',
        entityId: outcome.booking.id,
        payload: {
          calendarId: cal.id,
          contactId: outcome.contactId,
          startsAt: outcome.booking.startsAt.toISOString(),
          endsAt: outcome.booking.endsAt.toISOString(),
          visitorEmail: outcome.booking.visitorEmail,
          conferenceUrl: outcome.booking.conferenceUrl,
        },
        ipAddress: req.ip,
      });

      const { manageTokenHash: _hidden, ...safeBooking } = outcome.booking;
      res.status(201).json({
        booking: safeBooking,
        manageToken: rawManageToken,
        manageUrl: `/book/manage/${rawManageToken}`,
      });
    } catch (err) {
      if (isPgCode(err, '23P01')) {
        res.status(409).json({
          error: 'Time slot conflict: this host was just booked for an overlapping time.',
        });
        return;
      }
      if (err instanceof Error && err.message.includes('Stripe is not configured')) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  // Tokenized self-serve manage lookup
  router.get('/api/public/bookings/manage/:token', bookLimit, async (req: Request, res: Response, next) => {
    try {
      const tokenHash = sha256Hex(String(req.params.token || ''));
      const sysDb = getSystemDb();
      const [row] = await sysDb
        .select()
        .from(bookings)
        .where(eq(bookings.manageTokenHash, tokenHash))
        .limit(1);
      if (!row) {
        res.status(404).json({ error: 'Booking manage link is invalid or expired.' });
        return;
      }
      const [cal] = await sysDb
        .select({
          id: calendars.id,
          slug: calendars.slug,
          name: calendars.name,
          durationMinutes: calendars.durationMinutes,
          timezone: calendars.timezone,
        })
        .from(calendars)
        .where(eq(calendars.id, row.calendarId))
        .limit(1);

      const { manageTokenHash: _h, ...safeBooking } = row;
      res.json({ booking: safeBooking, calendar: cal });
    } catch (err) {
      next(err);
    }
  });

  // Tokenized reschedule
  router.post(
    '/api/public/bookings/manage/:token/reschedule',
    bookLimit,
    async (req: Request, res: Response, next) => {
      try {
        const parsed = rescheduleSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Valid startsAt ISO timestamp is required.' });
          return;
        }
        const tokenHash = sha256Hex(String(req.params.token || ''));
        const sysDb = getSystemDb();
        const [existing] = await sysDb
          .select()
          .from(bookings)
          .where(eq(bookings.manageTokenHash, tokenHash))
          .limit(1);
        if (!existing) {
          res.status(404).json({ error: 'Booking not found.' });
          return;
        }
        if (existing.status === 'cancelled') {
          res.status(400).json({ error: 'Cancelled bookings cannot be rescheduled.' });
          return;
        }

        const [member] = await sysDb
          .select({ userId: workspaceMemberships.userId })
          .from(workspaceMemberships)
          .where(eq(workspaceMemberships.workspaceId, existing.workspaceId))
          .orderBy(asc(workspaceMemberships.createdAt))
          .limit(1);
        if (!member) {
          res.status(500).json({ error: 'Workspace owner unavailable.' });
          return;
        }

        const newStart = new Date(parsed.data.startsAt);
        const durMs = existing.endsAt.getTime() - existing.startsAt.getTime();
        const newEnd = new Date(newStart.getTime() + durMs);
        const nextTz =
          parsed.data.visitorTimezone && isValidIanaTimezone(parsed.data.visitorTimezone)
            ? parsed.data.visitorTimezone
            : existing.visitorTimezone;

        const updated = await withTenantDb(
          { userId: member.userId, workspaceId: existing.workspaceId },
          async (tx) => {
            const [row] = await tx
              .update(bookings)
              .set({
                startsAt: newStart,
                endsAt: newEnd,
                visitorTimezone: nextTz,
                status: 'confirmed',
                updatedAt: new Date(),
              })
              .where(eq(bookings.id, existing.id))
              .returning();

            if (row.contactId) {
              await tx.insert(activities).values({
                workspaceId: row.workspaceId,
                contactId: row.contactId,
                actorUserId: row.hostUserId || member.userId,
                activityType: 'note',
                summary: `Booking rescheduled from ${existing.startsAt.toISOString()} to ${newStart.toISOString()}`,
                payloadJson: {
                  event: 'booking.rescheduled',
                  bookingId: row.id,
                  previousStartsAt: existing.startsAt.toISOString(),
                  newStartsAt: newStart.toISOString(),
                },
              });
            }
            return row;
          }
        );

        await domainEvents.emit({
          type: 'booking.rescheduled',
          workspaceId: existing.workspaceId,
          actorUserId: updated.hostUserId || member.userId,
          entityType: 'booking',
          entityId: updated.id,
          payload: {
            calendarId: updated.calendarId,
            contactId: updated.contactId,
            previousStartsAt: existing.startsAt.toISOString(),
            newStartsAt: newStart.toISOString(),
          },
          ipAddress: req.ip,
        });

        const { manageTokenHash: _h, ...safeBooking } = updated;
        res.json({ booking: safeBooking });
      } catch (err) {
        if (isPgCode(err, '23P01')) {
          res.status(409).json({ error: 'Selected reschedule slot is already booked.' });
          return;
        }
        next(err);
      }
    }
  );

  // Tokenized cancel
  router.post(
    '/api/public/bookings/manage/:token/cancel',
    bookLimit,
    async (req: Request, res: Response, next) => {
      try {
        const parsed = cancelSchema.safeParse(req.body ?? {});
        const reason = parsed.success ? parsed.data.reason : 'Cancelled by visitor';
        const tokenHash = sha256Hex(String(req.params.token || ''));
        const sysDb = getSystemDb();
        const [existing] = await sysDb
          .select()
          .from(bookings)
          .where(eq(bookings.manageTokenHash, tokenHash))
          .limit(1);
        if (!existing) {
          res.status(404).json({ error: 'Booking not found.' });
          return;
        }
        const [member] = await sysDb
          .select({ userId: workspaceMemberships.userId })
          .from(workspaceMemberships)
          .where(eq(workspaceMemberships.workspaceId, existing.workspaceId))
          .orderBy(asc(workspaceMemberships.createdAt))
          .limit(1);
        if (!member) {
          res.status(500).json({ error: 'Workspace owner unavailable.' });
          return;
        }

        const updated = await withTenantDb(
          { userId: member.userId, workspaceId: existing.workspaceId },
          async (tx) => {
            const [row] = await tx
              .update(bookings)
              .set({ status: 'cancelled', cancelledReason: reason, updatedAt: new Date() })
              .where(eq(bookings.id, existing.id))
              .returning();

            if (row.externalEventId && row.hostUserId) {
              const [conn] = await tx
                .select()
                .from(calendarConnections)
                .where(
                  and(
                    eq(calendarConnections.workspaceId, row.workspaceId),
                    eq(calendarConnections.userId, row.hostUserId),
                    eq(calendarConnections.status, 'active')
                  )
                )
                .limit(1);
              if (conn) {
                try {
                  const token = await getValidAccessToken(tx, conn);
                  if (token) {
                    const adapter = getCalendarSyncAdapter(conn.provider as CalendarSyncProvider);
                    await adapter.deleteEvent({
                      accessToken: token,
                      externalCalendarId: conn.externalCalendarId,
                      externalEventId: row.externalEventId,
                    });
                  }
                } catch (err) {
                  console.warn('[calendars] external delete skipped:', (err as Error).message);
                }
              }
            }

            if (row.contactId) {
              await tx.insert(activities).values({
                workspaceId: row.workspaceId,
                contactId: row.contactId,
                actorUserId: row.hostUserId || member.userId,
                activityType: 'note',
                summary: `Booking cancelled: ${reason}`,
                payloadJson: { event: 'booking.cancelled', bookingId: row.id, reason },
              });
            }
            return row;
          }
        );

        await domainEvents.emit({
          type: 'booking.cancelled',
          workspaceId: existing.workspaceId,
          actorUserId: updated.hostUserId || member.userId,
          entityType: 'booking',
          entityId: updated.id,
          payload: { calendarId: updated.calendarId, contactId: updated.contactId, reason },
          ipAddress: req.ip,
        });

        const { manageTokenHash: _h, ...safeBooking } = updated;
        res.json({ booking: safeBooking });
      } catch (err) {
        next(err);
      }
    }
  );

  // OAuth2 callback for Google Calendar & Microsoft Outlook/Graph (CSRF verified via Redis state)
  router.get('/api/calendar/oauth/:provider/callback', async (req: Request, res: Response, next) => {
    try {
      const providerRaw = String(req.params.provider || '');
      if (providerRaw !== 'google' && providerRaw !== 'microsoft') {
        res.status(400).send('Invalid calendar provider.');
        return;
      }
      const provider = providerRaw as CalendarSyncProvider;
      const code = String(req.query.code || '');
      const state = String(req.query.state || '');
      if (!code || !state) {
        res.status(400).send('Missing OAuth code or state.');
        return;
      }

      const redisKey = `lp:cal_oauth:${state}`;
      const rawState = await getRedis().get(redisKey);
      if (!rawState) {
        res.status(400).send('Invalid or expired OAuth state.');
        return;
      }
      await getRedis().del(redisKey);
      const parsedState = JSON.parse(rawState) as {
        workspaceId: string;
        userId: string;
        provider: CalendarSyncProvider;
        redirectUri: string;
      };
      if (parsedState.provider !== provider) {
        res.status(400).send('OAuth provider mismatch.');
        return;
      }

      const adapter = getCalendarSyncAdapter(provider);
      const tokens = await adapter.exchangeCode({ code, redirectUri: parsedState.redirectUri });

      await withTenantDb(
        { userId: parsedState.userId, workspaceId: parsedState.workspaceId },
        async (tx) => {
          const [existing] = await tx
            .select({ id: calendarConnections.id })
            .from(calendarConnections)
            .where(
              and(
                eq(calendarConnections.workspaceId, parsedState.workspaceId),
                eq(calendarConnections.userId, parsedState.userId),
                eq(calendarConnections.provider, provider)
              )
            )
            .limit(1);

          const values = {
            accountEmail: tokens.accountEmail,
            accessTokenEncrypted: encryptOAuthToken(tokens.accessToken),
            refreshTokenEncrypted: encryptOAuthToken(tokens.refreshToken),
            expiresAt: tokens.expiresAt,
            status: 'active',
            updatedAt: new Date(),
          };
          if (existing) {
            await tx.update(calendarConnections).set(values).where(eq(calendarConnections.id, existing.id));
          } else {
            await tx.insert(calendarConnections).values({
              workspaceId: parsedState.workspaceId,
              userId: parsedState.userId,
              provider,
              externalCalendarId: 'primary',
              ...values,
            });
          }
        }
      );

      if (req.query.format === 'json') {
        res.json({ ok: true, provider, accountEmail: tokens.accountEmail });
        return;
      }
      res.redirect('/?tab=calendars&connected=' + encodeURIComponent(provider));
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// ==========================================
// ADMIN ROUTER (/api/calendars*, /api/bookings*, /api/calendar-connections*)
// ==========================================
export function createCalendarsAdminRouter(apiRateLimit: RequestHandler) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // List workspace calendars, hosts, rules, overrides, members & intake forms
  router.get('/calendars', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const data = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) => {
          const calRows = await tx
            .select()
            .from(calendars)
            .where(and(eq(calendars.workspaceId, auth.workspaceId), isNull(calendars.deletedAt)))
            .orderBy(desc(calendars.createdAt));
          const hostRows = await tx
            .select()
            .from(calendarHosts)
            .where(eq(calendarHosts.workspaceId, auth.workspaceId));
          const ruleRows = await tx
            .select()
            .from(availabilityRules)
            .where(eq(availabilityRules.workspaceId, auth.workspaceId))
            .orderBy(asc(availabilityRules.dayOfWeek), asc(availabilityRules.startTime));
          const overrideRows = await tx
            .select()
            .from(dateOverrides)
            .where(eq(dateOverrides.workspaceId, auth.workspaceId))
            .orderBy(asc(dateOverrides.overrideDate));
          const formRows = await tx
            .select({ id: forms.id, name: forms.name, slug: forms.slug })
            .from(forms)
            .where(and(eq(forms.workspaceId, auth.workspaceId), isNull(forms.deletedAt)));
          const memberIds = await tx
            .select({ userId: workspaceMemberships.userId, role: workspaceMemberships.role })
            .from(workspaceMemberships)
            .where(eq(workspaceMemberships.workspaceId, auth.workspaceId));

          return { calRows, hostRows, ruleRows, overrideRows, formRows, memberIds };
        }
      );

      // Resolve member display info safely via getSystemDb() (leadpulse_app intentionally cannot read lp_v2.users)
      const userIdList = data.memberIds.map((m) => m.userId);
      const profiles =
        userIdList.length > 0
          ? await getSystemDb()
              .select({ id: users.id, fullName: users.fullName, email: users.email })
              .from(users)
              .where(inArray(users.id, userIdList))
          : [];
      const profileMap = new Map(profiles.map((p) => [p.id, p]));

      const members = data.memberIds.map((m) => ({
        userId: m.userId,
        role: m.role,
        fullName: profileMap.get(m.userId)?.fullName || 'Member',
        email: profileMap.get(m.userId)?.email || '',
      }));

      const items = data.calRows.map((c) => ({
        ...c,
        hosts: data.hostRows.filter((h) => h.calendarId === c.id),
        rules: data.ruleRows.filter((r) => r.calendarId === c.id),
        overrides: data.overrideRows.filter((o) => o.calendarId === c.id),
      }));

      res.json({ calendars: items, members, intakeForms: data.formRows });
    } catch (err) {
      next(err);
    }
  });

  // Create calendar (+ default host + Mon-Fri 09:00-17:00 rules)
  router.post(
    '/calendars',
    requireRole('owner', 'admin', 'manager'),
    async (req: Request, res: Response, next) => {
      try {
        const auth = req.auth!;
        const parsed = calendarCreateSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid calendar payload.' });
          return;
        }
        const d = parsed.data;
        const suffix = generateOpaqueToken(3).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5);
        const slug = `${slugify(d.slug || d.name, 'cal')}-${suffix}`;

        const created = await withTenantDb(
          { userId: auth.userId, workspaceId: auth.workspaceId },
          async (tx) => {
            const [cal] = await tx
              .insert(calendars)
              .values({
                workspaceId: auth.workspaceId,
                slug,
                name: d.name,
                description: d.description,
                calendarType: d.calendarType,
                roundRobinMode: d.roundRobinMode,
                timezone: d.timezone,
                durationMinutes: d.durationMinutes,
                slotIncrementMinutes: d.slotIncrementMinutes,
                bufferBeforeMinutes: d.bufferBeforeMinutes,
                bufferAfterMinutes: d.bufferAfterMinutes,
                minNoticeMinutes: d.minNoticeMinutes,
                bookingHorizonDays: d.bookingHorizonDays,
                dailyCap: d.dailyCap ?? null,
                capacity: d.capacity,
                serviceMenuJson: d.serviceMenu,
                intakeFormId: d.intakeFormId ?? null,
                depositAmountCents: d.depositAmountCents,
                depositCurrency: d.depositCurrency.toUpperCase(),
                autoConference: d.autoConference,
                color: d.color,
                isActive: d.isActive,
              })
              .returning();

            await tx.insert(calendarHosts).values({
              workspaceId: auth.workspaceId,
              calendarId: cal.id,
              userId: auth.userId,
              displayName: auth.fullName,
              weight: 1,
              priority: 0,
            });

            if (d.defaultRules) {
              await tx.insert(availabilityRules).values(
                [1, 2, 3, 4, 5].map((dow) => ({
                  workspaceId: auth.workspaceId,
                  calendarId: cal.id,
                  hostUserId: null,
                  dayOfWeek: dow,
                  startTime: '09:00',
                  endTime: '17:00',
                  isActive: true,
                }))
              );
            }
            return cal;
          }
        );

        res.status(201).json({ calendar: created });
      } catch (err) {
        if (isPgCode(err, '23505')) {
          res.status(409).json({ error: 'Calendar slug already exists.' });
          return;
        }
        next(err);
      }
    }
  );

  // Update calendar
  router.patch(
    '/calendars/:id',
    requireRole('owner', 'admin', 'manager'),
    async (req: Request, res: Response, next) => {
      try {
        const auth = req.auth!;
        const calId = parseUuid(req.params.id);
        if (!calId) {
          res.status(400).json({ error: 'Invalid calendar id.' });
          return;
        }
        const parsed = calendarUpdateSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid update.' });
          return;
        }
        const d = parsed.data;
        const patch: Record<string, unknown> = { updatedAt: new Date() };
        if (d.name !== undefined) patch.name = d.name;
        if (d.description !== undefined) patch.description = d.description;
        if (d.calendarType !== undefined) patch.calendarType = d.calendarType;
        if (d.roundRobinMode !== undefined) patch.roundRobinMode = d.roundRobinMode;
        if (d.timezone !== undefined) patch.timezone = d.timezone;
        if (d.durationMinutes !== undefined) patch.durationMinutes = d.durationMinutes;
        if (d.slotIncrementMinutes !== undefined) patch.slotIncrementMinutes = d.slotIncrementMinutes;
        if (d.bufferBeforeMinutes !== undefined) patch.bufferBeforeMinutes = d.bufferBeforeMinutes;
        if (d.bufferAfterMinutes !== undefined) patch.bufferAfterMinutes = d.bufferAfterMinutes;
        if (d.minNoticeMinutes !== undefined) patch.minNoticeMinutes = d.minNoticeMinutes;
        if (d.bookingHorizonDays !== undefined) patch.bookingHorizonDays = d.bookingHorizonDays;
        if (d.dailyCap !== undefined) patch.dailyCap = d.dailyCap;
        if (d.capacity !== undefined) patch.capacity = d.capacity;
        if (d.serviceMenu !== undefined) patch.serviceMenuJson = d.serviceMenu;
        if (d.intakeFormId !== undefined) patch.intakeFormId = d.intakeFormId;
        if (d.depositAmountCents !== undefined) patch.depositAmountCents = d.depositAmountCents;
        if (d.depositCurrency !== undefined) patch.depositCurrency = d.depositCurrency.toUpperCase();
        if (d.autoConference !== undefined) patch.autoConference = d.autoConference;
        if (d.color !== undefined) patch.color = d.color;
        if (d.isActive !== undefined) patch.isActive = d.isActive;

        const [updated] = await withTenantDb(
          { userId: auth.userId, workspaceId: auth.workspaceId },
          async (tx) =>
            tx
              .update(calendars)
              .set(patch)
              .where(and(eq(calendars.id, calId), eq(calendars.workspaceId, auth.workspaceId), isNull(calendars.deletedAt)))
              .returning()
        );
        if (!updated) {
          res.status(404).json({ error: 'Calendar not found.' });
          return;
        }
        res.json({ calendar: updated });
      } catch (err) {
        next(err);
      }
    }
  );

  // Soft-delete calendar
  router.delete(
    '/calendars/:id',
    requireRole('owner', 'admin', 'manager'),
    async (req: Request, res: Response, next) => {
      try {
        const auth = req.auth!;
        const calId = parseUuid(req.params.id);
        if (!calId) {
          res.status(400).json({ error: 'Invalid calendar id.' });
          return;
        }
        const rows = await withTenantDb(
          { userId: auth.userId, workspaceId: auth.workspaceId },
          async (tx) =>
            tx
              .update(calendars)
              .set({ deletedAt: new Date(), isActive: false, updatedAt: new Date() })
              .where(and(eq(calendars.id, calId), eq(calendars.workspaceId, auth.workspaceId)))
              .returning({ id: calendars.id })
        );
        if (!rows.length) {
          res.status(404).json({ error: 'Calendar not found.' });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    }
  );

  // Replace hosts for a calendar
  router.post(
    '/calendars/:id/hosts',
    requireRole('owner', 'admin', 'manager'),
    async (req: Request, res: Response, next) => {
      try {
        const auth = req.auth!;
        const calId = parseUuid(req.params.id);
        if (!calId) {
          res.status(400).json({ error: 'Invalid calendar id.' });
          return;
        }
        const parsed = hostsUpdateSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid hosts payload.' });
          return;
        }
        const hostRows = await withTenantDb(
          { userId: auth.userId, workspaceId: auth.workspaceId },
          async (tx) => {
            const [cal] = await tx
              .select({ id: calendars.id })
              .from(calendars)
              .where(and(eq(calendars.id, calId), eq(calendars.workspaceId, auth.workspaceId)))
              .limit(1);
            if (!cal) return null;

            await tx.delete(calendarHosts).where(eq(calendarHosts.calendarId, calId));
            return tx
              .insert(calendarHosts)
              .values(
                parsed.data.hosts.map((h) => ({
                  workspaceId: auth.workspaceId,
                  calendarId: calId,
                  userId: h.userId,
                  displayName: h.displayName,
                  weight: h.weight,
                  priority: h.priority,
                }))
              )
              .returning();
          }
        );
        if (!hostRows) {
          res.status(404).json({ error: 'Calendar not found.' });
          return;
        }
        res.json({ hosts: hostRows });
      } catch (err) {
        next(err);
      }
    }
  );

  // Replace weekly availability rules
  router.post(
    '/calendars/:id/rules',
    requireRole('owner', 'admin', 'manager'),
    async (req: Request, res: Response, next) => {
      try {
        const auth = req.auth!;
        const calId = parseUuid(req.params.id);
        if (!calId) {
          res.status(400).json({ error: 'Invalid calendar id.' });
          return;
        }
        const parsed = rulesUpdateSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid rules payload.' });
          return;
        }
        const hostFilter = parsed.data.hostUserId ?? null;
        const rows = await withTenantDb(
          { userId: auth.userId, workspaceId: auth.workspaceId },
          async (tx) => {
            const [cal] = await tx
              .select({ id: calendars.id })
              .from(calendars)
              .where(and(eq(calendars.id, calId), eq(calendars.workspaceId, auth.workspaceId)))
              .limit(1);
            if (!cal) return null;

            await tx
              .delete(availabilityRules)
              .where(
                and(
                  eq(availabilityRules.calendarId, calId),
                  hostFilter
                    ? eq(availabilityRules.hostUserId, hostFilter)
                    : isNull(availabilityRules.hostUserId)
                )
              );

            if (parsed.data.rules.length === 0) return [];
            return tx
              .insert(availabilityRules)
              .values(
                parsed.data.rules.map((r) => ({
                  workspaceId: auth.workspaceId,
                  calendarId: calId,
                  hostUserId: hostFilter,
                  dayOfWeek: r.dayOfWeek,
                  startTime: r.startTime,
                  endTime: r.endTime,
                  isActive: r.isActive,
                }))
              )
              .returning();
          }
        );
        if (rows === null) {
          res.status(404).json({ error: 'Calendar not found.' });
          return;
        }
        res.json({ rules: rows });
      } catch (err) {
        next(err);
      }
    }
  );

  // Add date override
  router.post(
    '/calendars/:id/overrides',
    requireRole('owner', 'admin', 'manager'),
    async (req: Request, res: Response, next) => {
      try {
        const auth = req.auth!;
        const calId = parseUuid(req.params.id);
        if (!calId) {
          res.status(400).json({ error: 'Invalid calendar id.' });
          return;
        }
        const parsed = overrideCreateSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid override.' });
          return;
        }
        const d = parsed.data;
        const [created] = await withTenantDb(
          { userId: auth.userId, workspaceId: auth.workspaceId },
          async (tx) =>
            tx
              .insert(dateOverrides)
              .values({
                workspaceId: auth.workspaceId,
                calendarId: calId,
                hostUserId: d.hostUserId ?? null,
                overrideDate: d.overrideDate,
                isUnavailable: d.isUnavailable,
                startTime: d.isUnavailable ? null : d.startTime ?? '09:00',
                endTime: d.isUnavailable ? null : d.endTime ?? '17:00',
                reason: d.reason,
              })
              .returning()
        );
        res.status(201).json({ override: created });
      } catch (err) {
        next(err);
      }
    }
  );

  router.delete(
    '/calendars/:id/overrides/:overrideId',
    requireRole('owner', 'admin', 'manager'),
    async (req: Request, res: Response, next) => {
      try {
        const auth = req.auth!;
        const calId = parseUuid(req.params.id);
        const ovId = parseUuid(req.params.overrideId);
        if (!calId || !ovId) {
          res.status(400).json({ error: 'Invalid ID.' });
          return;
        }
        await withTenantDb(
          { userId: auth.userId, workspaceId: auth.workspaceId },
          async (tx) =>
            tx
              .delete(dateOverrides)
              .where(
                and(
                  eq(dateOverrides.id, ovId),
                  eq(dateOverrides.calendarId, calId),
                  eq(dateOverrides.workspaceId, auth.workspaceId)
                )
              )
        );
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    }
  );

  // List bookings
  router.get('/bookings', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const calId = req.query.calendarId ? parseUuid(req.query.calendarId) : null;
      const status = typeof req.query.status === 'string' ? req.query.status : '';
      const rows = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) => {
          const conds = [eq(bookings.workspaceId, auth.workspaceId)];
          if (calId) conds.push(eq(bookings.calendarId, calId));
          if (['confirmed', 'rescheduled', 'cancelled', 'no_show'].includes(status)) {
            conds.push(eq(bookings.status, status as any));
          }
          return tx
            .select({
              id: bookings.id,
              calendarId: bookings.calendarId,
              hostUserId: bookings.hostUserId,
              contactId: bookings.contactId,
              serviceId: bookings.serviceId,
              startsAt: bookings.startsAt,
              endsAt: bookings.endsAt,
              visitorTimezone: bookings.visitorTimezone,
              visitorName: bookings.visitorName,
              visitorEmail: bookings.visitorEmail,
              visitorPhone: bookings.visitorPhone,
              intakeAnswersJson: bookings.intakeAnswersJson,
              status: bookings.status,
              conferenceUrl: bookings.conferenceUrl,
              depositStatus: bookings.depositStatus,
              notes: bookings.notes,
              cancelledReason: bookings.cancelledReason,
              createdAt: bookings.createdAt,
            })
            .from(bookings)
            .where(and(...conds))
            .orderBy(desc(bookings.startsAt))
            .limit(150);
        }
      );
      res.json({ bookings: rows });
    } catch (err) {
      next(err);
    }
  });

  // Update booking status (confirmed / cancelled / no_show -> Contact 360° timeline!)
  router.post(
    '/bookings/:id/status',
    requireRole('owner', 'admin', 'manager', 'agent'),
    async (req: Request, res: Response, next) => {
      try {
        const auth = req.auth!;
        const bookingId = parseUuid(req.params.id);
        if (!bookingId) {
          res.status(400).json({ error: 'Invalid booking id.' });
          return;
        }
        const parsed = bookingStatusUpdateSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid status.' });
          return;
        }
        const { status, reason } = parsed.data;
        const updated = await withTenantDb(
          { userId: auth.userId, workspaceId: auth.workspaceId },
          async (tx) => {
            const [row] = await tx
              .update(bookings)
              .set({
                status,
                ...(reason !== undefined ? { cancelledReason: reason } : {}),
                updatedAt: new Date(),
              })
              .where(and(eq(bookings.id, bookingId), eq(bookings.workspaceId, auth.workspaceId)))
              .returning();
            if (!row) return null;

            if (row.contactId) {
              await tx.insert(activities).values({
                workspaceId: auth.workspaceId,
                contactId: row.contactId,
                actorUserId: auth.userId,
                activityType: 'note',
                summary: `Booking marked as ${status}${reason ? `: ${reason}` : ''}`,
                payloadJson: {
                  event: status === 'no_show' ? 'booking.no_show' : status === 'cancelled' ? 'booking.cancelled' : 'booking.updated',
                  bookingId: row.id,
                  status,
                },
              });
            }
            return row;
          }
        );
        if (!updated) {
          res.status(404).json({ error: 'Booking not found.' });
          return;
        }
        if (status === 'no_show' || status === 'cancelled') {
          await domainEvents.emit({
            type: status === 'no_show' ? 'booking.no_show' : 'booking.cancelled',
            workspaceId: auth.workspaceId,
            actorUserId: auth.userId,
            entityType: 'booking',
            entityId: updated.id,
            payload: { calendarId: updated.calendarId, contactId: updated.contactId, reason: reason ?? '' },
            ipAddress: req.ip,
          });
        }
        const { manageTokenHash: _h, ...safeBooking } = updated;
        res.json({ booking: safeBooking });
      } catch (err) {
        if (isPgCode(err, '23P01')) {
          res.status(409).json({ error: 'Cannot re-confirm: slot overlaps another confirmed booking.' });
          return;
        }
        next(err);
      }
    }
  );

  // List external calendar connections (never returns encrypted tokens!)
  router.get('/calendar-connections', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .select({
              id: calendarConnections.id,
              userId: calendarConnections.userId,
              provider: calendarConnections.provider,
              accountEmail: calendarConnections.accountEmail,
              externalCalendarId: calendarConnections.externalCalendarId,
              webhookChannelId: calendarConnections.webhookChannelId,
              webhookExpiresAt: calendarConnections.webhookExpiresAt,
              status: calendarConnections.status,
              expiresAt: calendarConnections.expiresAt,
              updatedAt: calendarConnections.updatedAt,
            })
            .from(calendarConnections)
            .where(eq(calendarConnections.workspaceId, auth.workspaceId))
      );
      res.json({ connections: rows });
    } catch (err) {
      next(err);
    }
  });

  // Start Google / Microsoft OAuth2 flow (stores CSRF state in Redis for 10 min)
  router.post(
    '/calendar-connections/:provider/authorize',
    async (req: Request, res: Response, next) => {
      try {
        const auth = req.auth!;
        const providerRaw = String(req.params.provider || '');
        if (providerRaw !== 'google' && providerRaw !== 'microsoft') {
          res.status(400).json({ error: 'Provider must be google or microsoft.' });
          return;
        }
        const provider = providerRaw as CalendarSyncProvider;
        const env = getEnv();
        const redirectUri = `${env.APP_ORIGIN.replace(/\/$/, '')}/api/calendar/oauth/${provider}/callback`;
        const state = generateOpaqueToken(24);
        const adapter = getCalendarSyncAdapter(provider);
        const authorizeUrl = adapter.getAuthorizeUrl({ state, redirectUri });

        await getRedis().set(
          `lp:cal_oauth:${state}`,
          JSON.stringify({
            workspaceId: auth.workspaceId,
            userId: auth.userId,
            provider,
            redirectUri,
          }),
          'EX',
          600
        );
        res.json({ authorizeUrl, state });
      } catch (err) {
        if (err instanceof Error && err.message.includes('not configured')) {
          res.status(400).json({ error: err.message });
          return;
        }
        next(err);
      }
    }
  );

  // Renew webhook watch channel
  router.post('/calendar-connections/:id/renew', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const connId = parseUuid(req.params.id);
      if (!connId) {
        res.status(400).json({ error: 'Invalid connection id.' });
        return;
      }
      const env = getEnv();
      const updated = await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) => {
          const [conn] = await tx
            .select()
            .from(calendarConnections)
            .where(
              and(
                eq(calendarConnections.id, connId),
                eq(calendarConnections.workspaceId, auth.workspaceId)
              )
            )
            .limit(1);
          if (!conn) return null;
          const token = await getValidAccessToken(tx, conn);
          if (!token) throw new Error('Connection token is missing or expired.');
          const adapter = getCalendarSyncAdapter(conn.provider as CalendarSyncProvider);
          const watch = await adapter.renewWatchChannel({
            accessToken: token,
            externalCalendarId: conn.externalCalendarId,
            webhookUrl: `${env.APP_ORIGIN.replace(/\/$/, '')}/api/calendar/webhooks/${conn.provider}`,
            channelId: conn.webhookChannelId,
          });
          const [saved] = await tx
            .update(calendarConnections)
            .set({
              webhookChannelId: watch.webhookChannelId,
              webhookExpiresAt: watch.webhookExpiresAt,
              updatedAt: new Date(),
            })
            .where(eq(calendarConnections.id, conn.id))
            .returning({
              id: calendarConnections.id,
              provider: calendarConnections.provider,
              webhookChannelId: calendarConnections.webhookChannelId,
              webhookExpiresAt: calendarConnections.webhookExpiresAt,
              status: calendarConnections.status,
            });
          return saved;
        }
      );
      if (!updated) {
        res.status(404).json({ error: 'Connection not found.' });
        return;
      }
      res.json({ connection: updated });
    } catch (err) {
      next(err);
    }
  });

  // Disconnect calendar connection
  router.delete('/calendar-connections/:id', async (req: Request, res: Response, next) => {
    try {
      const auth = req.auth!;
      const connId = parseUuid(req.params.id);
      if (!connId) {
        res.status(400).json({ error: 'Invalid connection id.' });
        return;
      }
      await withTenantDb(
        { userId: auth.userId, workspaceId: auth.workspaceId },
        async (tx) =>
          tx
            .update(calendarConnections)
            .set({
              status: 'disconnected',
              accessTokenEncrypted: null,
              refreshTokenEncrypted: null,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(calendarConnections.id, connId),
                eq(calendarConnections.workspaceId, auth.workspaceId)
              )
            )
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
