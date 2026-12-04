import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { ApiError } from './api';
import { trackEvent } from './analytics';

export type AbandonMethod = 'claude_oauth' | 'codex_paste' | 'codex_oauth' | 'codex_device';
/**
 * `cancel` and `back` are the user's choice. `modal_closed` is the connect
 * dialog's X. `unmounted` is a component that went away for any other reason
 * (navigation, reload, a parent re-render), so it is not a choice.
 */
export type AbandonVia = 'cancel' | 'back' | 'modal_closed' | 'unmounted' | 'timeout';

const ABANDONABLE: readonly string[] = ['claude_oauth', 'codex_paste', 'codex_oauth', 'codex_device'];

const CODEX_SIGNIN_TIMEOUT = 'Timed out waiting for the ChatGPT sign-in to finish.';

/** The main process says only this when the user never finished in the browser. */
export function isCodexSignInTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.includes(CODEX_SIGNIN_TIMEOUT);
}

export function errorCode(error: unknown): string | null {
  return error instanceof ApiError && error.code ? error.code : null;
}

export interface SignInAbandon {
  begin: (agent: string, method: string, options?: { resumed?: boolean }) => void;
  /** Whether the sign-in tab opened. A blocked popup is the likeliest silent failure. */
  tabOpened: (opened: boolean) => void;
  /** True while a sign-in is tracked. */
  active: () => boolean;
  end: () => void;
  abandon: (via: AbandonVia) => void;
}

interface Attempt {
  startedAt: number;
  agent: string;
  method: string;
  resumed: boolean;
  tabOpened: boolean | null;
  hiddenMs: number;
  hiddenSince: number | null;
  wasHidden: boolean;
}

let modalClosedAt = 0;

/** The connect dialog calls this just before its X or Cancel closes it. */
export function noteSignInModalClosed(): void {
  modalClosedAt = Date.now();
}

function unmountReason(): AbandonVia {
  return Date.now() - modalClosedAt < 1000 ? 'modal_closed' : 'unmounted';
}

/**
 * Tracks one sign-in at a time and reports it as abandoned, once, when it
 * ends without `end()`: the user backs out, or the component unmounts.
 * `was_hidden` and `hidden_ms` count the time the page was in the background,
 * which is where a user goes to approve the sign-in.
 */
export function useSignInAbandon(): SignInAbandon {
  const current = useRef<Attempt | null>(null);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onVisibility = () => {
      const attempt = current.current;
      if (!attempt) return;
      if (document.visibilityState === 'hidden') {
        attempt.wasHidden = true;
        attempt.hiddenSince ??= Date.now();
      } else if (attempt.hiddenSince !== null) {
        attempt.hiddenMs += Date.now() - attempt.hiddenSince;
        attempt.hiddenSince = null;
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const begin = useCallback((agent: string, method: string, options?: { resumed?: boolean }) => {
    if (!ABANDONABLE.includes(method)) return;
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    current.current = {
      startedAt: Date.now(), agent, method, resumed: options?.resumed ?? false, tabOpened: null,
      hiddenMs: 0, hiddenSince: hidden ? Date.now() : null, wasHidden: hidden,
    };
  }, []);
  const tabOpened = useCallback((opened: boolean) => {
    if (current.current) current.current.tabOpened = opened;
  }, []);
  const active = useCallback(() => current.current !== null, []);
  const end = useCallback(() => {
    current.current = null;
  }, []);
  const abandon = useCallback((via: AbandonVia) => {
    const started = current.current;
    if (!started) return;
    current.current = null;
    const now = Date.now();
    trackEvent('cloud_provider_signin_abandoned', {
      provider: 'selfhosted',
      agent: started.agent,
      method: started.method,
      via,
      elapsed_ms: now - started.startedAt,
      was_hidden: started.wasHidden,
      hidden_ms: started.hiddenMs + (started.hiddenSince !== null ? now - started.hiddenSince : 0),
      tab_opened: started.tabOpened,
      resumed: started.resumed,
    });
  }, []);

  useEffect(() => () => abandon(unmountReason()), [abandon]);

  return useMemo(() => ({ begin, tabOpened, active, end, abandon }), [begin, tabOpened, active, end, abandon]);
}

const waiting = new Set<string>();
const waitingListeners = new Set<() => void>();

function subscribeWaiting(listener: () => void) {
  waitingListeners.add(listener);
  return () => {
    waitingListeners.delete(listener);
  };
}

function setSignInWaiting(key: string, on: boolean): void {
  const had = waiting.has(key);
  if (on) waiting.add(key);
  else waiting.delete(key);
  if (had !== on) waitingListeners.forEach((listener) => listener());
}

/** True while any Claude sign-in waits for its pasted code. The connect dialog then ignores a backdrop click. */
export function useSignInWaiting(): boolean {
  return useSyncExternalStore(subscribeWaiting, () => waiting.size > 0, () => false);
}

/** Keeps `key` marked as waiting while `on` is true and the caller is mounted. */
export function useMarkSignInWaiting(key: string, on: boolean): void {
  useEffect(() => {
    if (!on) return undefined;
    setSignInWaiting(key, true);
    return () => setSignInWaiting(key, false);
  }, [key, on]);
}
