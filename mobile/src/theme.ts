import AsyncStorage from '@react-native-async-storage/async-storage';
import type { WorkspaceBranding } from './types';

const BRANDING_CACHE_KEY = 'leadpulse.cachedBranding.v1';

export const DEFAULT_NEUTRAL_BRANDING: WorkspaceBranding = {
  workspaceId: '',
  appName: 'LeadConnect',
  logoUrl: '',
  icon192Url: '/icon-192.svg',
  icon512Url: '/icon-512.svg',
  primaryColor: '#2563eb',
  accentColor: '#059669',
  bgColor: '#f8fafc',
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

export function mergeBranding(partial: Partial<WorkspaceBranding>): WorkspaceBranding {
  return {
    ...DEFAULT_NEUTRAL_BRANDING,
    ...partial,
    enabledTabs:
      Array.isArray(partial.enabledTabs) && partial.enabledTabs.length > 0
        ? partial.enabledTabs
        : DEFAULT_NEUTRAL_BRANDING.enabledTabs,
    terminology: {
      ...DEFAULT_NEUTRAL_BRANDING.terminology,
      ...(partial.terminology || {}),
    },
  };
}

export async function cacheBrandingLocally(branding: WorkspaceBranding): Promise<void> {
  await AsyncStorage.setItem(BRANDING_CACHE_KEY, JSON.stringify(branding));
}

export async function loadCachedBranding(): Promise<WorkspaceBranding> {
  try {
    const raw = await AsyncStorage.getItem(BRANDING_CACHE_KEY);
    if (!raw) return DEFAULT_NEUTRAL_BRANDING;
    return mergeBranding(JSON.parse(raw));
  } catch {
    return DEFAULT_NEUTRAL_BRANDING;
  }
}
