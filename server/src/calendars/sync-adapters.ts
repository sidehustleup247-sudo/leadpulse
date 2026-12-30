import crypto from 'node:crypto';
import { decryptSecret, encryptSecret } from '../crypto.js';
import { getEnv } from '../env.js';

export type CalendarSyncProvider = 'google' | 'microsoft';

export interface CalendarBusyBlock {
  startsAt: Date;
  endsAt: Date;
}

export interface CalendarOAuthTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date;
  accountEmail: string;
}

export interface CalendarEventCreateResult {
  externalEventId: string;
  conferenceUrl: string | null;
}

export interface CalendarWatchResult {
  webhookChannelId: string;
  webhookExpiresAt: Date;
}

export interface CalendarSyncAdapter {
  readonly provider: CalendarSyncProvider;
  getAuthorizeUrl(params: { state: string; redirectUri: string }): string;
  exchangeCode(params: { code: string; redirectUri: string }): Promise<CalendarOAuthTokens>;
  refreshAccessToken(refreshToken: string): Promise<{ accessToken: string; expiresAt: Date }>;
  getBusyBlocks(params: {
    accessToken: string;
    externalCalendarId: string;
    timeMin: Date;
    timeMax: Date;
  }): Promise<CalendarBusyBlock[]>;
  createEvent(params: {
    accessToken: string;
    externalCalendarId: string;
    summary: string;
    description: string;
    startsAt: Date;
    endsAt: Date;
    attendeeEmail: string;
    attendeeName: string;
    createConference: boolean;
  }): Promise<CalendarEventCreateResult>;
  deleteEvent(params: {
    accessToken: string;
    externalCalendarId: string;
    externalEventId: string;
  }): Promise<void>;
  renewWatchChannel(params: {
    accessToken: string;
    externalCalendarId: string;
    webhookUrl: string;
    channelId?: string | null;
  }): Promise<CalendarWatchResult>;
}

class GoogleCalendarAdapter implements CalendarSyncAdapter {
  readonly provider = 'google' as const;

  private getCreds() {
    const env = getEnv();
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      throw new Error(
        'Google Calendar OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env.'
      );
    }
    return { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET };
  }

  getAuthorizeUrl(params: { state: string; redirectUri: string }): string {
    const { clientId } = this.getCreds();
    const qs = new URLSearchParams({
      client_id: clientId,
      redirect_uri: params.redirectUri,
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      scope: [
        'https://www.googleapis.com/auth/calendar.events',
        'https://www.googleapis.com/auth/calendar.readonly',
        'openid',
        'email',
      ].join(' '),
      state: params.state,
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${qs.toString()}`;
  }

  async exchangeCode(params: { code: string; redirectUri: string }): Promise<CalendarOAuthTokens> {
    const { clientId, clientSecret } = this.getCreds();
    const body = new URLSearchParams({
      code: params.code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: params.redirectUri,
      grant_type: 'authorization_code',
    });
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Google token exchange failed (${res.status}): ${json.error_description || json.error}`);

    let accountEmail = '';
    const meRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${json.access_token}` },
    }).catch(() => null);
    if (meRes?.ok) {
      const me = (await meRes.json().catch(() => ({}))) as Record<string, any>;
      accountEmail = String(me.email || '');
    }

    return {
      accessToken: String(json.access_token),
      refreshToken: json.refresh_token ? String(json.refresh_token) : null,
      expiresAt: new Date(Date.now() + Number(json.expires_in || 3600) * 1000),
      accountEmail,
    };
  }

  async refreshAccessToken(refreshToken: string) {
    const { clientId, clientSecret } = this.getCreds();
    const body = new URLSearchParams({
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'refresh_token',
    });
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Google token refresh failed (${res.status}): ${json.error}`);
    return {
      accessToken: String(json.access_token),
      expiresAt: new Date(Date.now() + Number(json.expires_in || 3600) * 1000),
    };
  }

  async getBusyBlocks(params: {
    accessToken: string;
    externalCalendarId: string;
    timeMin: Date;
    timeMax: Date;
  }): Promise<CalendarBusyBlock[]> {
    const res = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        timeMin: params.timeMin.toISOString(),
        timeMax: params.timeMax.toISOString(),
        items: [{ id: params.externalCalendarId || 'primary' }],
      }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Google FreeBusy failed (${res.status})`);
    const calKey = params.externalCalendarId || 'primary';
    const busyList = (json.calendars?.[calKey]?.busy ?? []) as Array<{ start: string; end: string }>;
    return busyList.map((b) => ({ startsAt: new Date(b.start), endsAt: new Date(b.end) }));
  }

  async createEvent(params: {
    accessToken: string;
    externalCalendarId: string;
    summary: string;
    description: string;
    startsAt: Date;
    endsAt: Date;
    attendeeEmail: string;
    attendeeName: string;
    createConference: boolean;
  }): Promise<CalendarEventCreateResult> {
    const calId = encodeURIComponent(params.externalCalendarId || 'primary');
    const url = `https://www.googleapis.com/calendar/v3/calendars/${calId}/events${
      params.createConference ? '?conferenceDataVersion=1' : ''
    }`;
    const payload: Record<string, unknown> = {
      summary: params.summary,
      description: params.description,
      start: { dateTime: params.startsAt.toISOString() },
      end: { dateTime: params.endsAt.toISOString() },
      attendees: params.attendeeEmail
        ? [{ email: params.attendeeEmail, displayName: params.attendeeName }]
        : [],
    };
    if (params.createConference) {
      payload.conferenceData = {
        createRequest: {
          requestId: crypto.randomUUID(),
          conferenceSolutionKey: { type: 'hangoutsMeet' },
        },
      };
    }
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Google createEvent failed (${res.status})`);
    const meetUrl =
      json.hangoutLink ||
      (Array.isArray(json.conferenceData?.entryPoints)
        ? json.conferenceData.entryPoints.find((e: any) => e.entryPointType === 'video')?.uri
        : null) ||
      null;
    return { externalEventId: String(json.id || ''), conferenceUrl: meetUrl };
  }

  async deleteEvent(params: {
    accessToken: string;
    externalCalendarId: string;
    externalEventId: string;
  }) {
    const calId = encodeURIComponent(params.externalCalendarId || 'primary');
    const evId = encodeURIComponent(params.externalEventId);
    await fetch(`https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${evId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${params.accessToken}` },
    });
  }

  async renewWatchChannel(params: {
    accessToken: string;
    externalCalendarId: string;
    webhookUrl: string;
    channelId?: string | null;
  }): Promise<CalendarWatchResult> {
    const calId = encodeURIComponent(params.externalCalendarId || 'primary');
    const newChannelId = crypto.randomUUID();
    const res = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${calId}/events/watch`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: newChannelId,
          type: 'web_hook',
          address: params.webhookUrl,
        }),
      }
    );
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Google watch renewal failed (${res.status})`);
    return {
      webhookChannelId: String(json.id || newChannelId),
      webhookExpiresAt: json.expiration
        ? new Date(Number(json.expiration))
        : new Date(Date.now() + 7 * 86_400_000),
    };
  }
}

class MicrosoftGraphCalendarAdapter implements CalendarSyncAdapter {
  readonly provider = 'microsoft' as const;

  private getCreds() {
    const env = getEnv();
    if (!env.MICROSOFT_CLIENT_ID || !env.MICROSOFT_CLIENT_SECRET) {
      throw new Error(
        'Microsoft Outlook/Graph OAuth is not configured. Set MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET in .env.'
      );
    }
    return { clientId: env.MICROSOFT_CLIENT_ID, clientSecret: env.MICROSOFT_CLIENT_SECRET };
  }

  getAuthorizeUrl(params: { state: string; redirectUri: string }): string {
    const { clientId } = this.getCreds();
    const qs = new URLSearchParams({
      client_id: clientId,
      redirect_uri: params.redirectUri,
      response_type: 'code',
      response_mode: 'query',
      scope: 'offline_access openid email Calendars.ReadWrite OnlineMeetings.ReadWrite',
      state: params.state,
    });
    return `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${qs.toString()}`;
  }

  async exchangeCode(params: { code: string; redirectUri: string }): Promise<CalendarOAuthTokens> {
    const { clientId, clientSecret } = this.getCreds();
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code: params.code,
      redirect_uri: params.redirectUri,
      grant_type: 'authorization_code',
    });
    const res = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Microsoft token exchange failed (${res.status}): ${json.error_description || json.error}`);

    let accountEmail = '';
    const meRes = await fetch('https://graph.microsoft.com/v1.0/me', {
      headers: { Authorization: `Bearer ${json.access_token}` },
    }).catch(() => null);
    if (meRes?.ok) {
      const me = (await meRes.json().catch(() => ({}))) as Record<string, any>;
      accountEmail = String(me.mail || me.userPrincipalName || '');
    }

    return {
      accessToken: String(json.access_token),
      refreshToken: json.refresh_token ? String(json.refresh_token) : null,
      expiresAt: new Date(Date.now() + Number(json.expires_in || 3600) * 1000),
      accountEmail,
    };
  }

  async refreshAccessToken(refreshToken: string) {
    const { clientId, clientSecret } = this.getCreds();
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });
    const res = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Microsoft token refresh failed (${res.status})`);
    return {
      accessToken: String(json.access_token),
      expiresAt: new Date(Date.now() + Number(json.expires_in || 3600) * 1000),
    };
  }

  async getBusyBlocks(params: {
    accessToken: string;
    externalCalendarId: string;
    timeMin: Date;
    timeMax: Date;
  }): Promise<CalendarBusyBlock[]> {
    const res = await fetch('https://graph.microsoft.com/v1.0/me/calendar/getSchedule', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        schedules: [params.externalCalendarId || 'me'],
        startTime: { dateTime: params.timeMin.toISOString(), timeZone: 'UTC' },
        endTime: { dateTime: params.timeMax.toISOString(), timeZone: 'UTC' },
      }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Microsoft getSchedule failed (${res.status})`);
    const items = (json.value?.[0]?.scheduleItems ?? []) as Array<{
      status?: string;
      start: { dateTime: string };
      end: { dateTime: string };
    }>;
    return items
      .filter((i) => i.status !== 'free')
      .map((i) => ({ startsAt: new Date(i.start.dateTime), endsAt: new Date(i.end.dateTime) }));
  }

  async createEvent(params: {
    accessToken: string;
    externalCalendarId: string;
    summary: string;
    description: string;
    startsAt: Date;
    endsAt: Date;
    attendeeEmail: string;
    attendeeName: string;
    createConference: boolean;
  }): Promise<CalendarEventCreateResult> {
    const res = await fetch('https://graph.microsoft.com/v1.0/me/events', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subject: params.summary,
        body: { contentType: 'Text', content: params.description },
        start: { dateTime: params.startsAt.toISOString(), timeZone: 'UTC' },
        end: { dateTime: params.endsAt.toISOString(), timeZone: 'UTC' },
        attendees: params.attendeeEmail
          ? [{ emailAddress: { address: params.attendeeEmail, name: params.attendeeName }, type: 'required' }]
          : [],
        isOnlineMeeting: params.createConference,
        ...(params.createConference ? { onlineMeetingProvider: 'teamsForBusiness' } : {}),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Microsoft createEvent failed (${res.status})`);
    return {
      externalEventId: String(json.id || ''),
      conferenceUrl: json.onlineMeeting?.joinUrl ? String(json.onlineMeeting.joinUrl) : null,
    };
  }

  async deleteEvent(params: {
    accessToken: string;
    externalCalendarId: string;
    externalEventId: string;
  }) {
    await fetch(
      `https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(params.externalEventId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${params.accessToken}` },
      }
    );
  }

  async renewWatchChannel(params: {
    accessToken: string;
    externalCalendarId: string;
    webhookUrl: string;
  }): Promise<CalendarWatchResult> {
    const expires = new Date(Date.now() + 2 * 86_400_000);
    const res = await fetch('https://graph.microsoft.com/v1.0/subscriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        changeType: 'created,updated,deleted',
        notificationUrl: params.webhookUrl,
        resource: 'me/events',
        expirationDateTime: expires.toISOString(),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new Error(`Microsoft subscription failed (${res.status})`);
    return {
      webhookChannelId: String(json.id || ''),
      webhookExpiresAt: json.expirationDateTime ? new Date(json.expirationDateTime) : expires,
    };
  }
}

const defaultAdapters: Record<CalendarSyncProvider, CalendarSyncAdapter> = {
  google: new GoogleCalendarAdapter(),
  microsoft: new MicrosoftGraphCalendarAdapter(),
};

const testOverrides: Partial<Record<CalendarSyncProvider, CalendarSyncAdapter>> = {};

export function getCalendarSyncAdapter(provider: CalendarSyncProvider): CalendarSyncAdapter {
  return testOverrides[provider] ?? defaultAdapters[provider];
}

export function setCalendarSyncAdapterForTests(
  provider: CalendarSyncProvider,
  adapter: CalendarSyncAdapter | null
) {
  if (adapter) testOverrides[provider] = adapter;
  else delete testOverrides[provider];
}

export function encryptOAuthToken(rawToken: string | null | undefined): string | null {
  if (!rawToken) return null;
  return encryptSecret(rawToken, getEnv().ENCRYPTION_MASTER_KEY);
}

export function decryptOAuthToken(encrypted: string | null | undefined): string | null {
  if (!encrypted) return null;
  return decryptSecret(encrypted, getEnv().ENCRYPTION_MASTER_KEY);
}
