import AsyncStorage from '@react-native-async-storage/async-storage';
import type { OfflineActionItem } from './types';

const QUEUE_KEY = 'leadpulse.offlineQueue.v1';

export async function readOfflineQueue(): Promise<OfflineActionItem[]> {
  try {
    const raw = await AsyncStorage.getItem(QUEUE_KEY);
    return raw ? (JSON.parse(raw) as OfflineActionItem[]) : [];
  } catch {
    return [];
  }
}

export async function enqueueOfflineAction(
  actionType: OfflineActionItem['actionType'],
  payload: Record<string, unknown>
): Promise<OfflineActionItem> {
  const queue = await readOfflineQueue();
  const item: OfflineActionItem = {
    clientActionId: `mob_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    actionType,
    payload,
    queuedAt: new Date().toISOString(),
    attempts: 0,
  };
  queue.push(item);
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  return item;
}

export async function flushOfflineQueue(
  replayFn: (items: OfflineActionItem[]) => Promise<{ results: Array<{ clientActionId: string; status: string }> }>
): Promise<{ applied: number; remaining: number }> {
  const queue = await readOfflineQueue();
  if (queue.length === 0) return { applied: 0, remaining: 0 };
  try {
    const res = await replayFn(queue);
    const doneIds = new Set(res.results.map((r) => r.clientActionId));
    const remaining = queue.filter((q) => !doneIds.has(q.clientActionId));
    await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(remaining));
    return { applied: doneIds.size, remaining: remaining.length };
  } catch {
    const bumped = queue.map((q) => ({ ...q, attempts: q.attempts + 1 }));
    await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(bumped));
    return { applied: 0, remaining: bumped.length };
  }
}
