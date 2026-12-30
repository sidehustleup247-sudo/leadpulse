import type { OfflineActionItem, WorkspaceBranding } from './types';

const API_BASE = (process.env.EXPO_PUBLIC_API_BASE_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');

async function request<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json as T;
}

export const mobileApi = {
  login: (email: string, password: string) =>
    request('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  fetchBranding: () => request<WorkspaceBranding>('/api/mobile/branding'),
  registerDevice: (body: {
    deviceName: string;
    platform: 'ios' | 'android';
    appVersion: string;
    biometricEnabled: boolean;
    pushProvider?: 'fcm' | 'apns';
    pushToken?: string;
  }) => request('/api/mobile/devices/register', { method: 'POST', body: JSON.stringify(body) }),
  replayOfflineQueue: (actions: OfflineActionItem[]) =>
    request<{ results: Array<{ clientActionId: string; status: string }> }>('/api/mobile/offline-sync', {
      method: 'POST',
      body: JSON.stringify({ actions }),
    }),
  sendQuickReply: (conversationId: string, body: string, mediaUri?: string) =>
    request(`/api/inbox/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ body, channel: 'sms', attachments: mediaUri ? [{ url: mediaUri }] : [] }),
    }),
  moveDealStage: (opportunityId: string, stageId: string) =>
    request(`/api/crm/opportunities/${encodeURIComponent(opportunityId)}/move`, {
      method: 'POST',
      body: JSON.stringify({ stageId }),
    }),
};
