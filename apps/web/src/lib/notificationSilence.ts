import { useEffect, useSyncExternalStore } from 'react';

export const NOTIFICATIONS_SILENCED_UNTIL_KEY = 'talyn.notifications.silencedUntil';
export const MAX_SILENCE_MINUTES = 7 * 24 * 60;
const listeners = new Set<() => void>();
let fallbackUntil = 0;
let useFallback = false;

function emitChange(): void {
  for (const listener of listeners) listener();
}

export function readNotificationsSilencedUntil(): number | null {
  let until = fallbackUntil;
  try {
    if (!useFallback) until = Number(localStorage.getItem(NOTIFICATIONS_SILENCED_UNTIL_KEY));
  } catch {
    // Keep the choice in memory when storage is blocked.
  }
  return Number.isSafeInteger(until) && until > Date.now() && until <= Date.now() + MAX_SILENCE_MINUTES * 60_000 ? until : null;
}

export function areNotificationsSilenced(): boolean {
  return readNotificationsSilencedUntil() !== null;
}

export function silenceNotifications(minutes: number): void {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_SILENCE_MINUTES) return;
  writeUntil(Date.now() + minutes * 60_000);
}

export function resumeNotifications(): void {
  writeUntil(0);
}

function writeUntil(until: number): void {
  fallbackUntil = until;
  try {
    localStorage.setItem(NOTIFICATIONS_SILENCED_UNTIL_KEY, String(until));
    useFallback = false;
  } catch {
    useFallback = true;
  }
  emitChange();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === NOTIFICATIONS_SILENCED_UNTIL_KEY || event.key === null) {
      useFallback = false;
      listener();
    }
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener('focus', listener);
  document.addEventListener('visibilitychange', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('focus', listener);
    document.removeEventListener('visibilitychange', listener);
  };
}

export function useNotificationsSilencedUntil(): number | null {
  const until = useSyncExternalStore(subscribe, readNotificationsSilencedUntil, () => null);
  useEffect(() => {
    if (until === null) return;
    const timer = window.setTimeout(emitChange, Math.max(0, until - Date.now()));
    return () => window.clearTimeout(timer);
  }, [until]);
  return until;
}
