import { cloudProviders } from '@talyn/client/native';
import type { CodexDeviceSignIn as CodexDeviceSession } from '@talyn/shared';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';

import { AppText, Button } from '../../../components/UI';
import { trackEvent } from '../../../lib/analytics';
import { mono } from '../../../theme/tokens';
import { CODEX_DEVICE_HINT, CODEX_DEVICE_SAFETY, accountErrorMessage, codexCountdown, errorCode, errorText, resumableCodexDeviceSignIn, type ConnectTarget } from './model';

/**
 * The ChatGPT device-code sign-in, like web `CodexDeviceSignInStep`. The user
 * types the code on auth.openai.com and the app polls the server at the
 * interval OpenAI asked for. The sign-in lives on the server, so it comes back
 * when the sheet opens again.
 */
export function CodexDeviceSignIn({ workspaceId, target, reconnecting, pending, onConnected }: {
  workspaceId: string; target: ConnectTarget; reconnecting: boolean; pending: CodexDeviceSession | null;
  onConnected(addedId?: string): Promise<void>;
}) {
  const [session, setSession] = useState<CodexDeviceSession | null>(() => resumableCodexDeviceSignIn(pending, target));
  const [ended, setEnded] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const mounted = useRef(true);
  const polling = useRef(false);
  const attempt = useRef<{ startedAt: number; resumed: boolean; opened: boolean } | null>(session ? { startedAt: Date.now(), resumed: true, opened: false } : null);

  const abandon = useCallback((via: 'cancel' | 'unmounted' | 'timeout') => {
    const current = attempt.current;
    if (!current) return;
    attempt.current = null;
    trackEvent('cloud_provider_signin_abandoned', {
      provider: 'selfhosted', agent: 'codex', method: 'codex_device', via, elapsed_ms: Date.now() - current.startedAt,
      tab_opened: current.opened, resumed: current.resumed,
    });
  }, []);
  useEffect(() => () => { mounted.current = false; abandon('unmounted'); }, [abandon]);

  const start = async (restart: boolean) => {
    setBusy(true); setError(null); setEnded(null);
    trackEvent('cloud_provider_signin_started', { provider: 'selfhosted', agent: 'codex', method: 'codex_device' });
    attempt.current = { startedAt: Date.now(), resumed: false, opened: false };
    try {
      const started = await cloudProviders.startCodexDeviceSignIn(workspaceId, { ...(target ?? {}), ...(restart ? { restart: true } : {}) });
      if (mounted.current) setSession(started);
    } catch (failure) {
      attempt.current = null;
      trackEvent('cloud_provider_connect_failed', { provider: 'selfhosted', agent: 'codex', stage: 'start', error: errorText(failure), error_code: errorCode(failure) });
      if (mounted.current) setError(accountErrorMessage(failure, 'Could not start the ChatGPT sign-in.'));
    } finally { if (mounted.current) setBusy(false); }
  };

  const poll = useCallback(async () => {
    if (!session || polling.current) return;
    polling.current = true;
    try {
      const result = await cloudProviders.pollCodexDeviceSignIn(workspaceId, session.pollId);
      if (!mounted.current) return;
      if (result.status === 'pending') {
        // OpenAI asked to slow down: poll at the new interval.
        if (result.intervalSec && result.intervalSec !== session.intervalSec) setSession({ ...session, intervalSec: result.intervalSec });
        return;
      }
      setSession(null);
      if (result.status === 'complete') {
        attempt.current = null;
        trackEvent('cloud_provider_connected', { provider: 'selfhosted', agent: 'codex' });
        await onConnected(target && 'newAccount' in target ? result.accountId : undefined);
        return;
      }
      if (result.status === 'expired') abandon('timeout');
      else {
        attempt.current = null;
        trackEvent('cloud_provider_connect_failed', { provider: 'selfhosted', agent: 'codex', stage: 'finish', error: (result.error ?? result.status).slice(0, 200), error_code: result.status });
      }
      setEnded(result.status === 'expired' ? 'The code expired.' : result.error ?? 'The sign-in did not finish.');
    } catch {
      // Retried on the next tick. The code is still good.
    } finally { polling.current = false; }
  }, [session, workspaceId, target, onConnected, abandon]);

  // Poll at OpenAI's interval while the app is in front, and at once when the
  // user comes back from the browser.
  useEffect(() => {
    if (!session) return undefined;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const timer = setInterval(() => { if (AppState.currentState !== 'background' && AppState.currentState !== 'inactive') void poll(); }, Math.max(1, session.intervalSec) * 1000);
    const subscription = AppState.addEventListener('change', (next) => { if (next === 'active') void poll(); });
    return () => { clearInterval(tick); clearInterval(timer); subscription.remove(); };
  }, [session, poll]);

  const open = async () => {
    if (!session?.verificationUrl.startsWith('https://')) return;
    if (attempt.current) attempt.current.opened = true;
    try { await WebBrowser.openBrowserAsync(session.verificationUrl); }
    catch { setError('Could not open ChatGPT. Go to auth.openai.com/codex/device in your browser.'); }
  };

  const copy = async () => {
    if (!session) return;
    try { await Clipboard.setStringAsync(session.userCode); setCopied(true); }
    catch { setCopied(false); }
  };

  const cancel = () => {
    abandon('cancel');
    if (session) void cloudProviders.cancelCodexDeviceSignIn(workspaceId, session.pollId).catch(() => undefined);
    setSession(null); setEnded(null); setError(null);
  };

  const hint = <AppText variant="meta" tone="muted">{CODEX_DEVICE_HINT}</AppText>;

  if (!session) return <View style={styles.stack}>
    <AppText variant="meta" tone="muted">
      Sign in with your ChatGPT account. You enter a code on OpenAI’s own page, and Talyn never sees your password.
    </AppText>
    {ended || error ? <AppText accessibilityRole="alert" variant="meta" tone="destructive">{ended ?? error}</AppText> : null}
    {ended || error
      ? <Button title="Try again" loading={busy} disabled={busy || !workspaceId} onPress={() => { void start(true); }} />
      : <Button title={reconnecting ? 'Sign in to ChatGPT again' : 'Sign in with ChatGPT'} loading={busy} disabled={busy || !workspaceId}
        onPress={() => { void start(false); }} />}
    {ended || error ? hint : null}
  </View>;

  return <View style={styles.stack}>
    <AppText variant="meta" tone="muted">Open ChatGPT and enter this code:</AppText>
    <AppText accessibilityLabel="ChatGPT sign-in code" selectable style={styles.code}>{session.userCode}</AppText>
    <View style={styles.actions}>
      <Button size="sm" title="Open ChatGPT" onPress={() => { void open(); }} />
      <Button size="sm" variant="secondary" title={copied ? 'Copied' : 'Copy code'} onPress={() => { void copy(); }} />
    </View>
    <AppText variant="meta" tone="muted" accessibilityRole="timer">{codexCountdown(session.expiresAt, now)}</AppText>
    <AppText variant="meta" tone="muted">{CODEX_DEVICE_SAFETY}</AppText>
    {hint}
    {error ? <AppText accessibilityRole="alert" variant="meta" tone="destructive">{error}</AppText> : null}
    <View style={styles.actions}>
      <Button size="sm" variant="quiet" title="Cancel" onPress={cancel} />
    </View>
  </View>;
}

const styles = StyleSheet.create({
  stack: { gap: 12 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  code: { ...mono(500), fontSize: 28, lineHeight: 36, letterSpacing: 4 },
});
