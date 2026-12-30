import * as LocalAuthentication from 'expo-local-authentication';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import type { DeepLinkTarget } from './types';

export function parseDeepLink(url: string): DeepLinkTarget {
  const clean = String(url || '').replace(/^leadpulse:\/\//, '');
  const [pathPart, queryPart] = clean.split('?');
  const [segment, entityId] = pathPart.split('/');
  const filter = queryPart ? new URLSearchParams(queryPart).get('filter') || undefined : undefined;

  if (segment === 'inbox') return { tab: 'inbox', entityId, filter };
  if (segment === 'pipelines') return { tab: 'pipelines', entityId };
  if (segment === 'contacts') return { tab: 'contacts', entityId };
  if (segment === 'calendar') return { tab: 'calendar', entityId };
  return { tab: 'dashboard', entityId };
}

export async function promptBiometricUnlock(): Promise<boolean> {
  const hasHardware = await LocalAuthentication.hasHardwareAsync();
  const enrolled = await LocalAuthentication.isEnrolledAsync();
  if (!hasHardware || !enrolled) return true;
  const res = await LocalAuthentication.authenticateAsync({
    promptMessage: 'Unlock your LeadConnect workspace',
    fallbackLabel: 'Use Passcode',
  });
  return res.success;
}

export async function registerForPushToken(): Promise<{ provider: 'fcm' | 'apns'; token: string } | null> {
  const { status: existing } = await Notifications.getPermissionsAsync();
  let finalStatus = existing;
  if (existing !== 'granted') {
    const req = await Notifications.requestPermissionsAsync();
    finalStatus = req.status;
  }
  if (finalStatus !== 'granted') return null;
  const tokenRes = await Notifications.getDevicePushTokenAsync();
  return {
    provider: Platform.OS === 'ios' ? 'apns' : 'fcm',
    token: String(tokenRes.data),
  };
}
