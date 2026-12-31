import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  activities,
  contacts,
  mobileDevices,
  opportunities,
  pushTokens,
  sessions,
  tasks,
  workspaceBranding,
  workspaceMemberships,
} from '../db/schema.js';
import { requireAuth, requireRole, SESSION_COOKIE_NAME } from '../middleware/auth.js';
import { getRedis } from '../redis.js';
import { dispatchWorkspacePush } from '../mobile/push.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '../../..');

// In-memory idempotency fallback when testing offline replays
const replayedKeys = new Set<string>();

const DEFAULT_BRANDING = {
  appName: 'LeadPulse',
  logoUrl: '',
  icon192Url: '/icon-192.svg',
  icon512Url: '/icon-512.svg',
  primaryColor: '#1f6b45',
  accentColor: '#6cc796',
  bgColor: '#f3f6f4',
  enabledTabs: ['inbox', 'pipelines', 'contacts', 'calendar', 'dashboard'],
  terminology: {
    lead: 'Lead',
    deal: 'Deal',
    contact: 'Contact',
    inbox: 'Inbox',
    calendar: 'Calendar',
    pipeline: 'Pipeline',
  },
};

function makeSvgIcon(size: number, color = '#1f6b45'): string {
  const safeColor = /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : '#1f6b45';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 32 32" fill="none">
  <rect width="32" height="32" rx="8" fill="${safeColor}"/>
  <rect x="0.75" y="0.75" width="30.5" height="30.5" rx="7.25" stroke="#6cc796" stroke-opacity="0.35" stroke-width="1.5"/>
  <path d="M4.5 18h5.3l3.8-9.2 4.6 14 3.4-4.8H27.5" stroke="#ffffff" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
}

async function resolveOptionalWorkspaceId(req: Request): Promise<string | null> {
  const raw = req.cookies?.[SESSION_COOKIE_NAME];
  if (typeof raw !== 'string' || !raw) return null;
  const [sess] = await getSystemDb()
    .select({ activeWorkspaceId: sessions.activeWorkspaceId, expiresAt: sessions.expiresAt, revokedAt: sessions.revokedAt })
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha256Hex(raw)), isNull(sessions.revokedAt)))
    .limit(1);
  if (!sess || sess.expiresAt.getTime() <= Date.now()) return null;
  return sess.activeWorkspaceId;
}

const brandingUpdateSchema = z.object({
  appName: z.string().trim().min(1).max(80).optional(),
  logoUrl: z.string().trim().max(500).optional(),
  icon192Url: z.string().trim().max(500).optional(),
  icon512Url: z.string().trim().max(500).optional(),
  primaryColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).optional(),
  accentColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).optional(),
  bgColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).optional(),
  enabledTabs: z.array(z.string().trim().min(1).max(40)).min(1).max(12).optional(),
  terminology: z.record(z.string().trim().min(1).max(40)).optional(),
});

const deviceRegisterSchema = z.object({
  deviceName: z.string().trim().min(1).max(120).default('Mobile Device'),
  platform: z.enum(['ios', 'android', 'web']).default('ios'),
  appVersion: z.string().trim().max(40).default('1.0.0'),
  biometricEnabled: z.boolean().default(false),
  pushProvider: z.enum(['fcm', 'apns', 'web_push']).optional(),
  pushToken: z.string().trim().min(8).max(2048).optional(),
  subscriptionJson: z.record(z.unknown()).optional(),
});

const offlineActionSchema = z.object({
  clientActionId: z.string().trim().min(1).max(120),
  actionType: z.enum(['note', 'stage_move', 'task_create']),
  payload: z.record(z.unknown()).default({}),
  queuedAt: z.string().optional(),
});

export function createMobilePublicRouter() {
  const router = Router();

  router.get('/sw.js', (_req: Request, res: Response) => {
    const filePath = path.join(FRONTEND_ROOT, 'sw.js');
    if (!fs.existsSync(filePath)) { res.status(404).send('// sw.js missing'); return; }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(filePath);
  });

  router.get('/icon.svg', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(makeSvgIcon(32));
  });
  router.get('/favicon.ico', (_req: Request, res: Response) => {
    res.redirect(302, '/icon.svg');
  });
  router.get('/icon-192.svg', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(makeSvgIcon(192));
  });
  router.get('/icon-512.svg', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(makeSvgIcon(512));
  });

  router.get('/manifest.webmanifest', async (req: Request, res: Response) => {
    const wsId = await resolveOptionalWorkspaceId(req);
    let b = DEFAULT_BRANDING;
    if (wsId) {
      const [row] = await getSystemDb().select().from(workspaceBranding).where(eq(workspaceBranding.workspaceId, wsId)).limit(1);
      if (row) {
        b = {
          ...DEFAULT_BRANDING,
          appName: row.appName,
          primaryColor: row.primaryColor,
          accentColor: row.accentColor,
          bgColor: row.bgColor,
          icon192Url: row.icon192Url,
          icon512Url: row.icon512Url,
        };
      }
    }
    res.setHeader('Content-Type', 'application/manifest+json');
    res.json({
      name: b.appName,
      short_name: b.appName.slice(0, 12),
      start_url: '/',
      display: 'standalone',
      background_color: b.bgColor,
      theme_color: b.primaryColor,
      icons: [
        { src: b.icon192Url || '/icon-192.svg', sizes: '192x192', type: 'image/svg+xml', purpose: 'any maskable' },
        { src: b.icon512Url || '/icon-512.svg', sizes: '512x512', type: 'image/svg+xml', purpose: 'any maskable' },
      ],
    });
  });

  return router;
}

export function createMobileAdminRouter(
  apiRateLimit: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  const router = Router();
  router.use(apiRateLimit, requireAuth);

  // Dynamic gray-label branding fetched immediately on mobile/PWA login!
  router.get('/mobile/branding', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(workspaceBranding).where(eq(workspaceBranding.workspaceId, auth.workspaceId)).limit(1)
      );
      if (!row) {
        res.json({ workspaceId: auth.workspaceId, ...DEFAULT_BRANDING });
        return;
      }
      res.json({
        workspaceId: auth.workspaceId,
        appName: row.appName,
        logoUrl: row.logoUrl,
        icon192Url: row.icon192Url,
        icon512Url: row.icon512Url,
        primaryColor: row.primaryColor,
        accentColor: row.accentColor,
        bgColor: row.bgColor,
        enabledTabs: row.enabledTabsJson,
        terminology: row.terminologyJson,
        updatedAt: row.updatedAt,
      });
    } catch (err) {
      next(err);
    }
  });

  router.put('/mobile/branding', requireRole('owner', 'admin', 'manager'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const parsed = brandingUpdateSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid branding.' }); return; }
      const d = parsed.data;
      const [row] = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx
          .insert(workspaceBranding)
          .values({
            workspaceId: auth.workspaceId,
            appName: d.appName ?? DEFAULT_BRANDING.appName,
            logoUrl: d.logoUrl ?? DEFAULT_BRANDING.logoUrl,
            icon192Url: d.icon192Url ?? DEFAULT_BRANDING.icon192Url,
            icon512Url: d.icon512Url ?? DEFAULT_BRANDING.icon512Url,
            primaryColor: d.primaryColor ?? DEFAULT_BRANDING.primaryColor,
            accentColor: d.accentColor ?? DEFAULT_BRANDING.accentColor,
            bgColor: d.bgColor ?? DEFAULT_BRANDING.bgColor,
            enabledTabsJson: d.enabledTabs ?? DEFAULT_BRANDING.enabledTabs,
            terminologyJson: d.terminology ?? DEFAULT_BRANDING.terminology,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: workspaceBranding.workspaceId,
            set: {
              ...(d.appName !== undefined ? { appName: d.appName } : {}),
              ...(d.logoUrl !== undefined ? { logoUrl: d.logoUrl } : {}),
              ...(d.icon192Url !== undefined ? { icon192Url: d.icon192Url } : {}),
              ...(d.icon512Url !== undefined ? { icon512Url: d.icon512Url } : {}),
              ...(d.primaryColor !== undefined ? { primaryColor: d.primaryColor } : {}),
              ...(d.accentColor !== undefined ? { accentColor: d.accentColor } : {}),
              ...(d.bgColor !== undefined ? { bgColor: d.bgColor } : {}),
              ...(d.enabledTabs !== undefined ? { enabledTabsJson: d.enabledTabs } : {}),
              ...(d.terminology !== undefined ? { terminologyJson: d.terminology } : {}),
              updatedAt: new Date(),
            },
          })
          .returning()
      );
      res.json({
        workspaceId: auth.workspaceId,
        appName: row.appName,
        logoUrl: row.logoUrl,
        icon192Url: row.icon192Url,
        icon512Url: row.icon512Url,
        primaryColor: row.primaryColor,
        accentColor: row.accentColor,
        bgColor: row.bgColor,
        enabledTabs: row.enabledTabsJson,
        terminology: row.terminologyJson,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/mobile/devices/register', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const parsed = deviceRegisterSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid device.' }); return; }
      const d = parsed.data;

      const out = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
        const [dev] = await tx
          .insert(mobileDevices)
          .values({
            workspaceId: auth.workspaceId,
            userId: auth.userId,
            deviceName: d.deviceName,
            platform: d.platform,
            appVersion: d.appVersion,
            biometricEnabled: d.biometricEnabled,
            lastSeenAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [mobileDevices.workspaceId, mobileDevices.userId, mobileDevices.deviceName],
            set: {
              platform: d.platform,
              appVersion: d.appVersion,
              biometricEnabled: d.biometricEnabled,
              lastSeenAt: new Date(),
            },
          })
          .returning();

        let tokenRow = null;
        if (d.pushProvider && d.pushToken) {
          const [pt] = await tx
            .insert(pushTokens)
            .values({
              workspaceId: auth.workspaceId,
              userId: auth.userId,
              deviceId: dev.id,
              provider: d.pushProvider,
              token: d.pushToken,
              subscriptionJson: d.subscriptionJson || {},
              isActive: true,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: pushTokens.token,
              set: {
                workspaceId: auth.workspaceId,
                userId: auth.userId,
                deviceId: dev.id,
                provider: d.pushProvider,
                isActive: true,
                updatedAt: new Date(),
              },
            })
            .returning();
          tokenRow = pt;
        }
        return { device: dev, pushToken: tokenRow };
      });
      res.status(201).json(out);
    } catch (err) {
      next(err);
    }
  });

  router.get('/mobile/push/tokens', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const rows = await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, (tx) =>
        tx.select().from(pushTokens).where(eq(pushTokens.workspaceId, auth.workspaceId)).orderBy(desc(pushTokens.createdAt))
      );
      res.json({ tokens: rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/mobile/push/test', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const eventType = String(req.body?.eventType || 'message.received');
      const entityId = typeof req.body?.entityId === 'string' ? req.body.entityId : undefined;
      const result = await dispatchWorkspacePush({
        workspaceId: auth.workspaceId,
        eventType,
        entityId,
        payload: req.body?.payload || {},
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Idempotent Offline Action Queue Replay (deduplicates by clientActionId!)
  router.post('/mobile/offline-sync', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = req.auth!;
      const parsed = z.array(offlineActionSchema).max(50).safeParse(req.body?.actions);
      if (!parsed.success) { res.status(400).json({ error: 'Invalid offline actions batch.' }); return; }

      const results = [];
      for (const act of parsed.data) {
        const dedupKey = `lp:offline:${auth.workspaceId}:${act.clientActionId}`;
        let alreadyProcessed = replayedKeys.has(dedupKey);
        if (!alreadyProcessed) {
          try {
            const setRes = await getRedis().set(dedupKey, '1', 'EX', 86400 * 7, 'NX');
            if (setRes === null) alreadyProcessed = true;
          } catch {
            // fallback in-memory set
          }
        }
        if (alreadyProcessed) {
          results.push({ clientActionId: act.clientActionId, status: 'deduplicated' });
          continue;
        }
        replayedKeys.add(dedupKey);

        await withTenantDb({ userId: auth.userId, workspaceId: auth.workspaceId }, async (tx) => {
          if (act.actionType === 'note') {
            const contactId = typeof act.payload.contactId === 'string' ? act.payload.contactId : null;
            const summary = String(act.payload.summary || 'Offline note').slice(0, 500);
            if (contactId) {
              await tx.insert(activities).values({
                workspaceId: auth.workspaceId,
                contactId,
                actorUserId: auth.userId,
                activityType: 'note',
                summary,
                payloadJson: { offlineClientActionId: act.clientActionId },
              });
            }
          } else if (act.actionType === 'task_create') {
            const title = String(act.payload.title || 'Follow-up task').slice(0, 200);
            await tx.insert(tasks).values({
              workspaceId: auth.workspaceId,
              title,
              contactId: typeof act.payload.contactId === 'string' ? act.payload.contactId : null,
              priority: 'medium',
            });
          } else if (act.actionType === 'stage_move') {
            const oppId = typeof act.payload.opportunityId === 'string' ? act.payload.opportunityId : null;
            const stageId = typeof act.payload.stageId === 'string' ? act.payload.stageId : null;
            if (oppId && stageId) {
              await tx
                .update(opportunities)
                .set({ stageId, updatedAt: new Date() })
                .where(and(eq(opportunities.id, oppId), eq(opportunities.workspaceId, auth.workspaceId)));
            }
          }
        });
        results.push({ clientActionId: act.clientActionId, status: 'applied' });
      }
      res.json({ ok: true, results });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
