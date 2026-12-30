import React, { useEffect, useState } from 'react';
import {
  Image,
  Linking,
  PanResponder,
  SafeAreaView,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import * as Notifications from 'expo-notifications';
import { mobileApi } from './src/api';
import { enqueueOfflineAction, flushOfflineQueue, readOfflineQueue } from './src/offlineQueue';
import { parseDeepLink, promptBiometricUnlock, registerForPushToken } from './src/pushAndBiometrics';
import { cacheBrandingLocally, DEFAULT_NEUTRAL_BRANDING, loadCachedBranding, mergeBranding } from './src/theme';
import type { MobileTabKey, WorkspaceBranding } from './src/types';

export default function App() {
  const [signedIn, setSignedIn] = useState(false);
  const [locked, setLocked] = useState(false);
  const [biometricOn, setBiometricOn] = useState(true);
  const [branding, setBranding] = useState<WorkspaceBranding>(DEFAULT_NEUTRAL_BRANDING);
  const [tab, setTab] = useState<MobileTabKey>('dashboard');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [draftReply, setDraftReply] = useState('');
  const [queuedCount, setQueuedCount] = useState(0);
  const [statusNote, setStatusNote] = useState('');
  const [swipeStage, setSwipeStage] = useState(0);
  const stages = ['New', 'Contacted', 'Booked', 'Proposal', 'Won'];

  useEffect(() => {
    void loadCachedBranding().then(setBranding);
    void readOfflineQueue().then((q) => setQueuedCount(q.length));

    const urlSub = Linking.addEventListener('url', ({ url }) => {
      const target = parseDeepLink(url);
      setTab(target.tab);
    });
    const notifSub = Notifications.addNotificationResponseReceivedListener((resp) => {
      const deepLink = String(resp.notification.request.content.data?.deepLink || '');
      if (deepLink) setTab(parseDeepLink(deepLink).tab);
    });
    return () => {
      urlSub.remove();
      notifSub.remove();
    };
  }, []);

  const swipeResponder = PanResponder.create({
    onMoveShouldSetPanResponder: (_evt, g) => Math.abs(g.dx) > 20,
    onPanResponderRelease: (_evt, g) => {
      if (g.dx > 40) setSwipeStage((s) => Math.min(stages.length - 1, s + 1));
      else if (g.dx < -40) setSwipeStage((s) => Math.max(0, s - 1));
    },
  });

  async function handleLogin() {
    try {
      await mobileApi.login(email.trim(), password);
      const remote = mergeBranding(await mobileApi.fetchBranding());
      setBranding(remote);
      await cacheBrandingLocally(remote);
      const push = await registerForPushToken().catch(() => null);
      await mobileApi.registerDevice({
        deviceName: 'Expo Mobile Device',
        platform: 'ios',
        appVersion: '1.0.0',
        biometricEnabled: biometricOn,
        pushProvider: push?.provider,
        pushToken: push?.token,
      }).catch(() => undefined);
      setSignedIn(true);
      setTab(remote.enabledTabs[0] || 'dashboard');
      setStatusNote(`Loaded branding for ${remote.appName}`);
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : 'Login failed');
    }
  }

  async function handlePickMmsPhoto() {
    const res = await ImagePicker.launchCameraAsync({ quality: 0.7 });
    if (!res.canceled && res.assets[0]?.uri) {
      setStatusNote(`MMS photo attached: ${res.assets[0].uri.slice(-18)}`);
    }
  }

  async function handleShareReviewQr() {
    await Share.share({ message: `Leave us a quick review: https://app.leadpulse.example/r/qr-request` });
  }

  async function handleSharePaymentLink() {
    await Share.share({ message: `Complete your payment securely: https://app.leadpulse.example/pay/invoice` });
  }

  async function handleQueueOfflineNote() {
    await enqueueOfflineAction('note', { summary: draftReply || 'Follow-up call completed' });
    setDraftReply('');
    setQueuedCount((await readOfflineQueue()).length);
    setStatusNote('Saved to offline action queue.');
  }

  async function handleSyncQueue() {
    const res = await flushOfflineQueue(mobileApi.replayOfflineQueue);
    setQueuedCount(res.remaining);
    setStatusNote(`Synced ${res.applied} offline action(s).`);
  }

  if (locked) {
    return (
      <SafeAreaView style={[styles.center, { backgroundColor: branding.bgColor }]}>
        <Text style={styles.title}>{branding.appName} Locked</Text>
        <TouchableOpacity
          style={[styles.btn, { backgroundColor: branding.primaryColor }]}
          onPress={async () => {
            if (await promptBiometricUnlock()) setLocked(false);
          }}
        >
          <Text style={styles.btnText}>Unlock with Face ID / Touch ID</Text>
        </TouchableOpacity>
      </SafeAreaView>
    );
  }

  if (!signedIn) {
    return (
      <SafeAreaView style={[styles.center, { backgroundColor: branding.bgColor }]}>
        <Text style={[styles.title, { color: branding.primaryColor }]}>{branding.appName}</Text>
        <Text style={styles.subtitle}>Neutral gray-labeled connector — themes dynamically on login</Text>
        <TextInput style={styles.input} placeholder="Email" value={email} onChangeText={setEmail} autoCapitalize="none" />
        <TextInput style={styles.input} placeholder="Password" value={password} onChangeText={setPassword} secureTextEntry />
        <TouchableOpacity style={[styles.btn, { backgroundColor: branding.primaryColor }]} onPress={handleLogin}>
          <Text style={styles.btnText}>Sign In</Text>
        </TouchableOpacity>
        {!!statusNote && <Text style={styles.meta}>{statusNote}</Text>}
      </SafeAreaView>
    );
  }

  const label = (k: string, fallback: string) => branding.terminology[k] || fallback;

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: branding.bgColor }]}>
      <View style={[styles.header, { borderBottomColor: branding.primaryColor }]}>
        {branding.logoUrl ? <Image source={{ uri: branding.logoUrl }} style={styles.logo} /> : null}
        <Text style={[styles.headerTitle, { color: branding.primaryColor }]}>{branding.appName}</Text>
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {!!statusNote && <Text style={styles.meta}>{statusNote}</Text>}

        {tab === 'inbox' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Quick-Reply {label('inbox', 'Inbox')}</Text>
            <TextInput style={styles.input} placeholder="Reply or type /snippet..." value={draftReply} onChangeText={setDraftReply} />
            <View style={styles.row}>
              <TouchableOpacity style={[styles.smallBtn, { backgroundColor: branding.primaryColor }]} onPress={handleQueueOfflineNote}>
                <Text style={styles.btnText}>Send / Queue</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.outlineBtn} onPress={handlePickMmsPhoto}>
                <Text>Camera / MMS</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {tab === 'pipelines' && (
          <View style={styles.card} {...swipeResponder.panHandlers}>
            <Text style={styles.cardTitle}>Swipeable {label('deal', 'Deal')} Card</Text>
            <Text style={styles.subtitle}>Stage: {stages[swipeStage]} (swipe left/right to move)</Text>
          </View>
        )}

        {tab === 'contacts' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{label('contact', 'Contact')} Actions</Text>
            <TouchableOpacity style={[styles.btn, { backgroundColor: branding.accentColor }]} onPress={() => void Linking.openURL('tel:+15551234567')}>
              <Text style={styles.btnText}>Click-to-Call / WebRTC Dialer</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.outlineBtn} onPress={handleShareReviewQr}>
              <Text>Share QR Review Request</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.outlineBtn} onPress={handleSharePaymentLink}>
              <Text>Share Stripe Payment Link</Text>
            </TouchableOpacity>
          </View>
        )}

        {tab === 'calendar' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{label('calendar', 'Calendar')}</Text>
            <Text style={styles.subtitle}>Upcoming bookings sync automatically with push alerts.</Text>
          </View>
        )}

        {tab === 'dashboard' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Workspace Security &amp; Sync</Text>
            <View style={styles.rowBetween}>
              <Text>Face ID / Touch ID Lock</Text>
              <Switch value={biometricOn} onValueChange={setBiometricOn} />
            </View>
            <TouchableOpacity style={styles.outlineBtn} onPress={() => setLocked(true)}>
              <Text>Lock App Now</Text>
            </TouchableOpacity>
            <Text style={styles.meta}>Offline queued actions: {queuedCount}</Text>
            <TouchableOpacity style={[styles.btn, { backgroundColor: branding.primaryColor }]} onPress={handleSyncQueue}>
              <Text style={styles.btnText}>Replay Offline Queue</Text>
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>

      <View style={styles.tabBar}>
        {branding.enabledTabs.map((t) => (
          <TouchableOpacity key={t} style={styles.tabBtn} onPress={() => setTab(t)}>
            <Text style={{ color: tab === t ? branding.primaryColor : '#64748b', fontWeight: tab === t ? '700' : '500', fontSize: 12 }}>
              {label(t, t.toUpperCase())}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { flex: 1, justifyContent: 'center', padding: 24, gap: 12 },
  header: { padding: 16, borderBottomWidth: 2, flexDirection: 'row', alignItems: 'center', gap: 10 },
  headerTitle: { fontSize: 20, fontWeight: '800' },
  logo: { width: 28, height: 28, borderRadius: 6 },
  body: { padding: 16, gap: 12 },
  card: { backgroundColor: '#fff', borderRadius: 12, padding: 16, gap: 10, borderWidth: 1, borderColor: '#e2e8f0' },
  cardTitle: { fontSize: 16, fontWeight: '700' },
  title: { fontSize: 26, fontWeight: '800' },
  subtitle: { fontSize: 13, color: '#475569' },
  meta: { fontSize: 12, color: '#64748b' },
  input: { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 8, padding: 12, backgroundColor: '#fff' },
  btn: { padding: 13, borderRadius: 9, alignItems: 'center' },
  smallBtn: { padding: 10, borderRadius: 8, flex: 1, alignItems: 'center' },
  outlineBtn: { padding: 10, borderRadius: 8, borderWidth: 1, borderColor: '#cbd5e1', alignItems: 'center' },
  btnText: { color: '#fff', fontWeight: '700' },
  row: { flexDirection: 'row', gap: 8 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  tabBar: { flexDirection: 'row', borderTopWidth: 1, borderTopColor: '#e2e8f0', paddingVertical: 12, backgroundColor: '#fff' },
  tabBtn: { flex: 1, alignItems: 'center' },
});
