import type { AntigravityLoginStatus } from '@talyn/shared';
import { cloudProviders, ApiError } from '@talyn/client/native';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { AppText, Button, Field, Input } from '../../../components/UI';
import { ANTIGRAVITY_STAGE_TEXT } from './model';

export function AntigravitySignIn({ workspaceId, accountId, autoStart = false, onConnected }: {
  workspaceId: string; accountId?: string; autoStart?: boolean; onConnected(id: string): void;
}) {
  const [login, setLogin] = useState<(AntigravityLoginStatus & { loginId: string }) | null>(null);
  const pending = useRef<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const mounted = useRef(true);
  const opened = useRef(false);
  const autoStarted = useRef(false);
  const onDone = useRef(onConnected);
  onDone.current = onConnected;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (pending.current) void cloudProviders.cancelAntigravitySignIn(workspaceId, pending.current).catch(() => undefined);
    };
  }, [workspaceId]);
  useEffect(() => {
    if (!login) return;
    const update = () => setElapsed(Math.max(0, Math.floor((Date.now() - login.startedAt) / 1000)));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [login?.startedAt]);
  useEffect(() => {
    if (!login) return;
    const loginId = login.loginId;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const status = await cloudProviders.antigravitySignInStatus(workspaceId, loginId);
        if (stopped || pending.current !== loginId) return;
        if (status.stage === 'connected' && status.accountId) {
          pending.current = null; setLogin(null); setCode(''); onDone.current(status.accountId);
          return;
        }
        if (status.stage === 'failed' || status.stage === 'canceled') {
          pending.current = null; setLogin(null);
          if (status.stage === 'failed') setError(status.error ?? 'Sign-in failed. Start again.');
          return;
        }
        setLogin({ ...status, loginId });
        if (status.stage === 'ready' && status.url && !opened.current) {
          opened.current = true;
          void WebBrowser.openBrowserAsync(status.url).catch(() => setError('Open the sign-in link to continue.'));
        }
      } catch (failure) {
        if (!stopped && failure instanceof ApiError && [403, 404].includes(failure.status)) {
          pending.current = null; setLogin(null);
        }
        if (!stopped) setError(failure instanceof Error ? failure.message : 'Could not check sign-in.');
      }
      if (!stopped && pending.current === loginId) timer = setTimeout(() => void poll(), 1000);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [workspaceId, login?.loginId, login?.stage]);
  const working = busy || Boolean(login && login.stage !== 'ready');
  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await action(); } catch (failure) { setError(failure instanceof Error ? failure.message : 'Sign-in failed.'); }
    finally { setBusy(false); }
  }, []);
  const start = useCallback(() => {
    opened.current = false; setElapsed(0);
    void run(async () => {
      const next = await cloudProviders.startAntigravitySignIn(workspaceId, accountId);
      if (!mounted.current) {
        await cloudProviders.cancelAntigravitySignIn(workspaceId, next.loginId);
        return;
      }
      pending.current = next.loginId; setLogin({ ...next, startedAt: Date.now() });
    });
  }, [workspaceId, accountId, run]);
  useEffect(() => {
    if (autoStart && !autoStarted.current) {
      autoStarted.current = true;
      start();
    }
  }, [autoStart, start]);
  return <View style={{ gap: 12 }}>
    <AppText variant="meta" tone="muted">The official CLI runs your sign-in in your own sandbox. Your saved sign-in is encrypted.</AppText>
    {!login && (accountId || error) && <Button title={working ? 'Starting…' : accountId && !error ? 'Reconnect Antigravity' : 'Try again'}
      loading={busy} disabled={working} onPress={start} />}
    {working && <View accessibilityRole="progressbar" style={{ flexDirection: 'row', gap: 8 }}>
      <ActivityIndicator />
      <AppText variant="meta">{ANTIGRAVITY_STAGE_TEXT[login?.stage ?? 'starting_box']} {elapsed}s</AppText>
    </View>}
    {login && login.stage !== 'ready' && <Button title={login.stage === 'saving' ? 'Saving…' : 'Starting…'} disabled onPress={() => undefined} />}
    {login?.stage === 'ready' && login.url && <>
      <AppText variant="meta" selectable>{login.url}</AppText>
      <Button title="Open Google sign-in" variant="quiet" onPress={() => { void WebBrowser.openBrowserAsync(login.url!); }} />
      <Field label="Code from Google"><Input accessibilityLabel="Code from Google" value={code} onChangeText={setCode} autoCapitalize="none" autoCorrect={false} editable={!busy} /></Field>
      <Button title="Finish sign-in" loading={busy} disabled={busy || !code.trim()} onPress={() => void run(async () => {
        const result = await cloudProviders.completeAntigravitySignIn(workspaceId, login.loginId, code.trim());
        if (pending.current === login.loginId) { setLogin({ ...login, ...result }); setCode(''); }
      })} />
    </>}
    {login && <Button title="Cancel" variant="quiet" onPress={() => void run(async () => {
      await cloudProviders.cancelAntigravitySignIn(workspaceId, login.loginId);
      pending.current = null; setLogin(null); setCode('');
    })} />}

    {error ? <AppText accessibilityRole="alert" tone="destructive">{error}</AppText> : null}
  </View>;
}
