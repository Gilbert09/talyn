import { cloudProviders } from '@talyn/client/native';
import * as WebBrowser from 'expo-web-browser';
import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { AppText, Button, Field, Input } from '../../../components/UI';

export function AntigravitySignIn({ workspaceId, accountId, onConnected }: {
  workspaceId: string; accountId?: string; onConnected(id: string): void;
}) {
  const [login, setLogin] = useState<{ loginId: string; url: string } | null>(null);
  const pending = useRef<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => () => {
    if (pending.current) void cloudProviders.cancelAntigravitySignIn(workspaceId, pending.current).catch(() => undefined);
  }, [workspaceId]);
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await action(); } catch (failure) { setError(failure instanceof Error ? failure.message : 'Sign-in failed.'); }
    finally { setBusy(false); }
  };
  return <View style={{ gap: 12 }}>
    <AppText variant="meta" tone="muted">The official CLI runs your sign-in in your own sandbox. Your saved sign-in is encrypted.</AppText>
    {!login ? <Button title={accountId ? 'Reconnect Antigravity' : 'Sign in to Google Antigravity'} loading={busy} disabled={busy} onPress={() => void run(async () => {
      const next = await cloudProviders.startAntigravitySignIn(workspaceId, accountId);
      pending.current = next.loginId; setLogin(next);
      await WebBrowser.openBrowserAsync(next.url);
    })} /> : <>
      <AppText variant="meta" selectable>{login.url}</AppText>
      <Button title="Open Google sign-in" variant="quiet" onPress={() => { void WebBrowser.openBrowserAsync(login.url); }} />
      <Field label="Code from Google"><Input accessibilityLabel="Code from Google" value={code} onChangeText={setCode} autoCapitalize="none" autoCorrect={false} editable={!busy} /></Field>
      <Button title="Finish sign-in" loading={busy} disabled={busy || !code.trim()} onPress={() => void run(async () => {
        const result = await cloudProviders.completeAntigravitySignIn(workspaceId, login.loginId, code.trim());
        pending.current = null; setLogin(null); setCode(''); onConnected(result.accountId);
      })} />
      <Button title="Cancel" variant="quiet" disabled={busy} onPress={() => void run(async () => {
        await cloudProviders.cancelAntigravitySignIn(workspaceId, login.loginId);
        pending.current = null; setLogin(null); setCode('');
      })} />
    </>}
    {error ? <AppText accessibilityRole="alert" tone="destructive">{error}</AppText> : null}
  </View>;
}
