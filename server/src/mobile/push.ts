import { and, eq } from 'drizzle-orm';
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
  title: string;
  body: string;
  eventType: string;
  deepLink: string;
  webDeepLink: string;
  entityId?: string;
}

export interface PushProviderAdapter {
  send(payload: PushMessagePayload): Promise<{ delivered: boolean; providerMsgId?: string; error?: string }>;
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
      return { deepLink: `leadpulse://reviews${idPart}`, webDeepLink: `/?tab=analytics&modal=reviews`, tab: 'reviews' };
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

class RealPushAdapter implements PushProviderAdapter {
  async send(payload: PushMessagePayload) {
    // Honest behavior: never pretend live FCM/APNs/VAPID sent when keys are unconfigured!
    if (payload.provider === 'fcm' && !process.env.FCM_SERVER_KEY) {
      return { delivered: false, error: 'FCM_SERVER_KEY not configured' };
    }
    if (payload.provider === 'apns' && !process.env.APNS_AUTH_KEY) {
      return { delivered: false, error: 'APNS_AUTH_KEY not configured' };
    }
    if (payload.provider === 'web_push' && !process.env.VAPID_PRIVATE_KEY) {
      return { delivered: false, error: 'VAPID_PRIVATE_KEY not configured' };
    }
    return { delivered: false, error: 'External push transport requires live provider endpoint setup' };
  }
}

let activePushAdapter: PushProviderAdapter = new RealPushAdapter();
export function setPushAdapterForTests(adapter: PushProviderAdapter | null) {
  activePushAdapter = adapter ?? new RealPushAdapter();
}

export async function dispatchWorkspacePush(params: {
  workspaceId: string;
  eventType: string;
  entityId?: string;
  title?: string;
  body?: string;
  payload?: Record<string, unknown>;
}): Promise<{ targeted: number; delivered: number; deepLink: string; webDeepLink: string }> {
  const sysDb = getSystemDb();
  const tokens = await sysDb
    .select()
    .from(pushTokens)
    .where(and(eq(pushTokens.workspaceId, params.workspaceId), eq(pushTokens.isActive, true)));

  const link = buildDeepLink(params.eventType, params.entityId);
  const copy = formatPushNotification(params.eventType, params.payload);
  let delivered = 0;

  for (const t of tokens) {
    const res = await activePushAdapter.send({
      workspaceId: params.workspaceId,
      provider: t.provider as 'fcm' | 'apns' | 'web_push',
      token: t.token,
      title: params.title || copy.title,
      body: params.body || copy.body,
      eventType: params.eventType,
      deepLink: link.deepLink,
      webDeepLink: link.webDeepLink,
      entityId: params.entityId,
    });
    if (res.delivered) delivered += 1;
  }
  return { targeted: tokens.length, delivered, ...link };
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
