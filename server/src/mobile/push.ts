import crypto from 'node:crypto';
import http2 from 'node:http2';
import { and, eq } from 'drizzle-orm';
import * as webPush from 'web-push';
import { getSystemDb } from '../db/index.js';
import { pushTokens } from '../db/schema.js';
import { domainEvents, type DomainEvent } from '../events.js';

export type MobilePushEventType =
  | 'contact.created'
  | 'message.received'
  | 'call.missed'
  | 'booking.created'
  | 'opportunity.won'
  | 'review.received'
  | 'document.signed';

export interface PushMessagePayload {
  workspaceId: string;
  provider: 'fcm' | 'apns' | 'web_push';
  token: string;
  subscriptionJson?: Record<string, unknown>;
  title: string;
  body: string;
  eventType: string;
  deepLink: string;
  webDeepLink: string;
  entityId?: string;
}

export interface PushSendResult {
  delivered: boolean;
  providerMsgId?: string;
  statusCode?: number;
  deactivateToken?: boolean;
  error?: string;
}

export interface PushProviderAdapter {
  send(payload: PushMessagePayload): Promise<PushSendResult>;
}

export interface FcmServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface PushTransportOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  apnsSendFn?: (req: {
    host: string;
    path: string;
    headers: Record<string, string>;
    body: string;
  }) => Promise<{ statusCode: number; apnsId?: string; bodyText: string }>;
  webPushSendFn?: (
    subscription: webPush.PushSubscription,
    body: string,
    options: webPush.RequestOptions
  ) => Promise<{ statusCode?: number; headers?: Record<string, string | string[] | undefined> }>;
  nowSec?: () => number;
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function normalizePem(pem: string): string {
  return pem.replace(/\\n/g, '\n').trim();
}

export function parseFcmServiceAccount(rawJson: string | undefined): FcmServiceAccount | null {
  if (!rawJson || !rawJson.trim()) return null;
  try {
    const parsed = JSON.parse(rawJson) as Partial<FcmServiceAccount>;
    if (
      typeof parsed.project_id === 'string' && parsed.project_id.trim() &&
      typeof parsed.client_email === 'string' && parsed.client_email.trim() &&
      typeof parsed.private_key === 'string' && parsed.private_key.includes('PRIVATE KEY')
    ) {
      return {
        project_id: parsed.project_id.trim(),
        client_email: parsed.client_email.trim(),
        private_key: normalizePem(parsed.private_key),
        token_uri: typeof parsed.token_uri === 'string' && parsed.token_uri.startsWith('https://')
          ? parsed.token_uri
          : 'https://oauth2.googleapis.com/token',
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function signFcmServiceAccountJwt(sa: FcmServiceAccount, nowSec = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );
  const signingInput = `${header}.${claims}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = b64url(signer.sign(normalizePem(sa.private_key)));
  return `${signingInput}.${sig}`;
}

export function signApnsProviderJwt(
  params: { keyId: string; teamId: string; authKeyPem: string },
  nowSec = Math.floor(Date.now() / 1000)
): string {
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: params.keyId }));
  const claims = b64url(JSON.stringify({ iss: params.teamId, iat: nowSec }));
  const signingInput = `${header}.${claims}`;
  const signer = crypto.createSign('SHA256');
  signer.update(signingInput);
  signer.end();
  // Apple APNs strictly requires raw IEEE P1363 (64-byte r||s) ES256 signature bytes!
  const sig = b64url(signer.sign({ key: normalizePem(params.authKeyPem), dsaEncoding: 'ieee-p1363' }));
  return `${signingInput}.${sig}`;
}

export function buildDeepLink(eventType: string, entityId?: string): { deepLink: string; webDeepLink: string; tab: string } {
  const idPart = entityId ? `/${encodeURIComponent(entityId)}` : '';
  switch (eventType) {
    case 'message.received':
      return { deepLink: `leadpulse://inbox${idPart}`, webDeepLink: `/?tab=inbox${entityId ? `&id=${encodeURIComponent(entityId)}` : ''}`, tab: 'inbox' };
    case 'call.missed':
      return { deepLink: `leadpulse://inbox${idPart}?filter=missed`, webDeepLink: `/?tab=inbox&filter=missed`, tab: 'inbox' };
    case 'booking.created':
      return { deepLink: `leadpulse://calendar${idPart}`, webDeepLink: `/?tab=calendars`, tab: 'calendars' };
    case 'opportunity.won':
      return { deepLink: `leadpulse://pipelines${idPart}`, webDeepLink: `/?tab=crm&view=pipeline`, tab: 'crm' };
    case 'review.received':
      return { deepLink: `leadpulse://reviews${idPart}`, webDeepLink: `/?tab=reviews`, tab: 'reviews' };
    case 'document.signed':
      return { deepLink: `leadpulse://docs${idPart}`, webDeepLink: `/?tab=docs`, tab: 'docs' };
    case 'contact.created':
    default:
      return { deepLink: `leadpulse://contacts${idPart}`, webDeepLink: `/?tab=crm`, tab: 'crm' };
  }
}

export function formatPushNotification(eventType: string, payload?: Record<string, unknown>): { title: string; body: string } {
  switch (eventType) {
    case 'contact.created':
      return { title: 'New Lead Captured', body: String(payload?.fullName || payload?.name || 'A new lead arrived in your CRM.') };
    case 'message.received':
      return { title: 'Inbound Message', body: String(payload?.preview || 'New SMS/chat message waiting in Inbox.') };
    case 'call.missed':
      return { title: 'Missed Call Alert', body: String(payload?.from || 'A prospect call was missed — tap to follow up.') };
    case 'booking.created':
      return { title: 'New Appointment Booked', body: String(payload?.title || 'A new calendar booking was confirmed.') };
    case 'opportunity.won':
      return { title: 'Deal Won!', body: String(payload?.title || 'An opportunity moved to Won.') };
    case 'review.received':
      return { title: 'New Customer Review', body: `Rated ${payload?.rating ?? '—'}★ — tap to reply.` };
    case 'document.signed':
      return { title: 'Document Signed', body: String(payload?.title || 'A contract has been completed and sealed.') };
    default:
      return { title: 'LeadPulse Alert', body: `Event: ${eventType}` };
  }
}

export function buildFcmV1Message(payload: PushMessagePayload) {
  return {
    message: {
      token: payload.token,
      notification: { title: payload.title, body: payload.body },
      data: {
        eventType: payload.eventType,
        deepLink: payload.deepLink,
        webDeepLink: payload.webDeepLink,
        entityId: payload.entityId || '',
      },
      android: {
        priority: 'HIGH',
        notification: { channel_id: 'leadpulse_alerts' },
      },
      apns: {
        payload: { aps: { sound: 'default' } },
      },
    },
  };
}

export function buildApnsPayload(payload: PushMessagePayload) {
  return {
    aps: {
      alert: { title: payload.title, body: payload.body },
      sound: 'default',
    },
    eventType: payload.eventType,
    deepLink: payload.deepLink,
    webDeepLink: payload.webDeepLink,
    ...(payload.entityId ? { entityId: payload.entityId } : {}),
  };
}

export function buildWebPushPayload(payload: PushMessagePayload): string {
  return JSON.stringify({
    title: payload.title,
    body: payload.body,
    eventType: payload.eventType,
    deepLink: payload.deepLink,
    webDeepLink: payload.webDeepLink,
    entityId: payload.entityId || '',
    icon: '/icon-192.svg',
    badge: '/icon-192.svg',
    tag: payload.eventType,
  });
}

export function shouldDeactivatePushToken(statusCode: number | undefined, bodyText = ''): boolean {
  if (statusCode === 404 || statusCode === 410) return true;
  return /UNREGISTERED|BadDeviceToken|DeviceTokenNotForTopic|NotRegistered|registration-token-not-registered|ExpiredToken/i.test(
    bodyText
  );
}

function defaultApnsHttp2Request(req: {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}): Promise<{ statusCode: number; apnsId?: string; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const client = http2.connect(`https://${req.host}`);
    let settled = false;
    const finish = (err?: unknown, res?: { statusCode: number; apnsId?: string; bodyText: string }) => {
      if (settled) return;
      settled = true;
      client.close();
      if (err) reject(err);
      else resolve(res!);
    };
    client.on('error', (err) => finish(err));
    const stream = client.request({
      ':method': 'POST',
      ':path': req.path,
      ...req.headers,
    });
    stream.setEncoding('utf8');
    let statusCode = 0;
    let apnsId: string | undefined;
    let bodyText = '';
    stream.on('response', (headers) => {
      statusCode = Number(headers[':status'] || 0);
      if (typeof headers['apns-id'] === 'string') apnsId = headers['apns-id'];
    });
    stream.on('data', (chunk) => {
      bodyText += chunk;
    });
    stream.on('error', (err) => finish(err));
    stream.on('end', () => finish(undefined, { statusCode, apnsId, bodyText }));
    stream.setTimeout(10_000, () => {
      stream.close();
      finish(new Error('APNs HTTP/2 request timed out'));
    });
    stream.end(req.body);
  });
}

function extractWebPushSubscription(payload: PushMessagePayload): webPush.PushSubscription | null {
  const candidate =
    payload.subscriptionJson && typeof payload.subscriptionJson.endpoint === 'string'
      ? payload.subscriptionJson
      : (() => {
          try {
            const parsed = JSON.parse(payload.token);
            return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
          } catch {
            return null;
          }
        })();
  if (!candidate) return null;
  const endpoint = typeof candidate.endpoint === 'string' ? candidate.endpoint : '';
  const keys = candidate.keys as Record<string, unknown> | undefined;
  const p256dh = typeof keys?.p256dh === 'string' ? keys.p256dh : '';
  const auth = typeof keys?.auth === 'string' ? keys.auth : '';
  if (!endpoint || !p256dh || !auth) return null;
  return { endpoint, keys: { p256dh, auth } };
}

export class RealPushAdapter implements PushProviderAdapter {
  private readonly opts: PushTransportOptions;
  private fcmTokenCache = new Map<string, { accessToken: string; expiresAtSec: number }>();
  private apnsJwtCache = new Map<string, { jwt: string; issuedAtSec: number }>();

  constructor(opts: PushTransportOptions = {}) {
    this.opts = opts;
  }

  private getEnv(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  private now(): number {
    return this.opts.nowSec ? this.opts.nowSec() : Math.floor(Date.now() / 1000);
  }

  private async getFcmAccessToken(sa: FcmServiceAccount): Promise<string> {
    const nowSec = this.now();
    const cached = this.fcmTokenCache.get(sa.client_email);
    if (cached && cached.expiresAtSec - 60 > nowSec) {
      return cached.accessToken;
    }
    const assertion = signFcmServiceAccountJwt(sa, nowSec);
    const fetchFn = this.opts.fetchFn ?? globalThis.fetch;
    const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
    const form = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });
    const res = await fetchFn(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string; error?: string };
    if (!res.ok || !data.access_token) {
      throw new Error(data.error_description || data.error || `FCM OAuth token exchange failed (HTTP ${res.status})`);
    }
    this.fcmTokenCache.set(sa.client_email, {
      accessToken: data.access_token,
      expiresAtSec: nowSec + Number(data.expires_in || 3600),
    });
    return data.access_token;
  }

  private getApnsJwt(keyId: string, teamId: string, authKeyPem: string): string {
    const nowSec = this.now();
    const cacheKey = `${teamId}:${keyId}`;
    const cached = this.apnsJwtCache.get(cacheKey);
    // Reuse APNs provider JWT for up to 45 min (Apple permits 20–60 min rotation window).
    if (cached && nowSec - cached.issuedAtSec < 2700) {
      return cached.jwt;
    }
    const jwt = signApnsProviderJwt({ keyId, teamId, authKeyPem }, nowSec);
    this.apnsJwtCache.set(cacheKey, { jwt, issuedAtSec: nowSec });
    return jwt;
  }

  async send(payload: PushMessagePayload): Promise<PushSendResult> {
    const env = this.getEnv();

    // 1. FCM HTTP v1 API (OAuth2 JWT via service account — NEVER legacy server key)
    if (payload.provider === 'fcm') {
      const sa = parseFcmServiceAccount(env.FCM_SERVICE_ACCOUNT_JSON);
      if (!sa) {
        return {
          delivered: false,
          error: 'FCM_SERVICE_ACCOUNT_JSON not configured (or missing project_id, client_email, or private_key).',
        };
      }
      try {
        const accessToken = await this.getFcmAccessToken(sa);
        const fetchFn = this.opts.fetchFn ?? globalThis.fetch;
        const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`;
        const res = await fetchFn(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(buildFcmV1Message(payload)),
        });
        const text = await res.text().catch(() => '');
        if (res.ok) {
          let name: string | undefined;
          try {
            name = (JSON.parse(text) as { name?: string }).name;
          } catch {}
          return { delivered: true, providerMsgId: name, statusCode: res.status };
        }
        return {
          delivered: false,
          statusCode: res.status,
          deactivateToken: shouldDeactivatePushToken(res.status, text),
          error: `FCM HTTP v1 failed (HTTP ${res.status}): ${text.slice(0, 200) || 'error'}`,
        };
      } catch (err) {
        return { delivered: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    // 2. Apple APNs HTTP/2 API (ES256 JWT)
    if (payload.provider === 'apns') {
      const keyId = (env.APNS_KEY_ID || '').trim();
      const teamId = (env.APNS_TEAM_ID || '').trim();
      const authKey = (env.APNS_AUTH_KEY || '').trim();
      const bundleId = (env.APNS_BUNDLE_ID || '').trim();
      if (!keyId || !teamId || !authKey || !bundleId) {
        const missing = [
          !keyId && 'APNS_KEY_ID',
          !teamId && 'APNS_TEAM_ID',
          !authKey && 'APNS_AUTH_KEY',
          !bundleId && 'APNS_BUNDLE_ID',
        ]
          .filter(Boolean)
          .join(', ');
        return { delivered: false, error: `APNs credentials missing: ${missing}` };
      }
      try {
        const jwt = this.getApnsJwt(keyId, teamId, authKey);
        const useSandbox = env.APNS_USE_SANDBOX === 'true' || env.APNS_USE_SANDBOX === '1';
        const host = useSandbox ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
        const sendApns = this.opts.apnsSendFn ?? defaultApnsHttp2Request;
        const res = await sendApns({
          host,
          path: `/3/device/${encodeURIComponent(payload.token)}`,
          headers: {
            authorization: `bearer ${jwt}`,
            'apns-topic': bundleId,
            'apns-push-type': 'alert',
            'apns-priority': '10',
            'content-type': 'application/json',
          },
          body: JSON.stringify(buildApnsPayload(payload)),
        });
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return { delivered: true, providerMsgId: res.apnsId, statusCode: res.statusCode };
        }
        return {
          delivered: false,
          statusCode: res.statusCode,
          deactivateToken: shouldDeactivatePushToken(res.statusCode, res.bodyText),
          error: `APNs HTTP/2 failed (HTTP ${res.statusCode}): ${res.bodyText.slice(0, 200) || 'error'}`,
        };
      } catch (err) {
        return { delivered: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    // 3. Web Push (VAPID via web-push)
    const publicKey = (env.VAPID_PUBLIC_KEY || '').trim();
    const privateKey = (env.VAPID_PRIVATE_KEY || '').trim();
    const subject = (env.VAPID_SUBJECT || '').trim();
    if (!publicKey || !privateKey || !subject) {
      const missing = [
        !publicKey && 'VAPID_PUBLIC_KEY',
        !privateKey && 'VAPID_PRIVATE_KEY',
        !subject && 'VAPID_SUBJECT',
      ]
        .filter(Boolean)
        .join(', ');
      return { delivered: false, error: `Web Push VAPID env vars missing: ${missing}` };
    }
    const subscription = extractWebPushSubscription(payload);
    if (!subscription) {
      return {
        delivered: false,
        deactivateToken: true,
        error: 'Web Push subscription JSON missing endpoint or p256dh/auth keys.',
      };
    }
    try {
      const wpSend = this.opts.webPushSendFn ?? webPush.sendNotification;
      const res = await wpSend(subscription, buildWebPushPayload(payload), {
        vapidDetails: { subject, publicKey, privateKey },
        TTL: 86400,
      });
      const statusCode = res?.statusCode ?? 201;
      return { delivered: statusCode >= 200 && statusCode < 300, statusCode };
    } catch (err: any) {
      const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : undefined;
      const bodyText = typeof err?.body === 'string' ? err.body : err?.message || '';
      return {
        delivered: false,
        statusCode,
        deactivateToken: shouldDeactivatePushToken(statusCode, bodyText),
        error: `Web Push failed${statusCode ? ` (HTTP ${statusCode})` : ''}: ${String(bodyText).slice(0, 200)}`,
      };
    }
  }
}

let activePushAdapter: PushProviderAdapter = new RealPushAdapter();
export function setPushAdapterForTests(adapter: PushProviderAdapter | null) {
  activePushAdapter = adapter ?? new RealPushAdapter();
}

export async function dispatchPushToTokens(params: {
  workspaceId: string;
  eventType: string;
  entityId?: string;
  title?: string;
  body?: string;
  payload?: Record<string, unknown>;
  tokens: Array<{
    id: string;
    provider: string;
    token: string;
    subscriptionJson?: Record<string, unknown>;
  }>;
  adapter?: PushProviderAdapter;
  deactivateToken?: (tokenId: string) => Promise<void> | void;
}): Promise<{
  targeted: number;
  delivered: number;
  failed: number;
  deactivated: number;
  errors: string[];
  deepLink: string;
  webDeepLink: string;
}> {
  const link = buildDeepLink(params.eventType, params.entityId);
  const copy = formatPushNotification(params.eventType, params.payload);
  const adapter = params.adapter ?? activePushAdapter;

  let delivered = 0;
  let failed = 0;
  let deactivated = 0;
  const errors: string[] = [];

  for (const t of params.tokens) {
    const res = await adapter.send({
      workspaceId: params.workspaceId,
      provider: t.provider as 'fcm' | 'apns' | 'web_push',
      token: t.token,
      subscriptionJson: t.subscriptionJson,
      title: params.title || copy.title,
      body: params.body || copy.body,
      eventType: params.eventType,
      deepLink: link.deepLink,
      webDeepLink: link.webDeepLink,
      entityId: params.entityId,
    });
    if (res.delivered) {
      delivered += 1;
    } else {
      failed += 1;
      if (res.error && errors.length < 10) errors.push(`${t.provider}: ${res.error}`);
      if (res.deactivateToken || res.statusCode === 404 || res.statusCode === 410) {
        if (params.deactivateToken) {
          await params.deactivateToken(t.id);
          deactivated += 1;
        }
      }
    }
  }
  return { targeted: params.tokens.length, delivered, failed, deactivated, errors, ...link };
}

export async function dispatchWorkspacePush(params: {
  workspaceId: string;
  eventType: string;
  entityId?: string;
  title?: string;
  body?: string;
  payload?: Record<string, unknown>;
}) {
  const sysDb = getSystemDb();
  const tokens = await sysDb
    .select()
    .from(pushTokens)
    .where(and(eq(pushTokens.workspaceId, params.workspaceId), eq(pushTokens.isActive, true)));

  return dispatchPushToTokens({
    ...params,
    tokens,
    deactivateToken: async (tokenId) => {
      await sysDb
        .update(pushTokens)
        .set({ isActive: false, updatedAt: new Date() })
        .where(eq(pushTokens.id, tokenId));
    },
  });
}

let listenerRegistered = false;
const SUBSCRIBED_EVENTS: MobilePushEventType[] = [
  'contact.created',
  'message.received',
  'call.missed',
  'booking.created',
  'opportunity.won',
  'review.received',
  'document.signed',
];

export function initMobilePushListener() {
  if (listenerRegistered) return;
  listenerRegistered = true;
  for (const evtName of SUBSCRIBED_EVENTS) {
    domainEvents.on(evtName, async (evt: DomainEvent) => {
      await dispatchWorkspacePush({
        workspaceId: evt.workspaceId,
        eventType: evt.type,
        entityId: evt.entityId,
        payload: evt.payload,
      });
    });
  }
}
