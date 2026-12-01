import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { prepareSignInWindow } from '../../lib/openExternal';
import { useWorkspaceStore } from '../../stores/workspace';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

export function AntigravityConnect({ workspaceId, accountId, onConnected, onChanged }: {
  workspaceId: string; accountId?: string; onConnected?: (accountId: string) => Promise<void>; onChanged?: () => Promise<void>;
}) {
  const enabled = useWorkspaceStore((s) => s.features?.antigravity === true);
  const [login, setLogin] = useState<{ loginId: string; url: string } | null>(null);
  const pending = useRef<string | null>(null);
  const [code, setCode] = useState('');
  const [key, setKey] = useState('');
  const [method, setMethod] = useState<'sign_in' | 'key' | null>(accountId ? 'sign_in' : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => () => {
    if (pending.current) void api.cloudProviders.cancelAntigravitySignIn(workspaceId, pending.current).catch(() => undefined);
  }, [workspaceId]);
  if (!enabled) return null;
  const connected = async (id: string) => { await onConnected?.(id); await onChanged?.(); };
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await action(); } catch (err) { setError(err instanceof Error ? err.message : 'Connection failed.'); }
    finally { setBusy(false); }
  };
  return <div className="space-y-2">
    {!method && <div className="flex gap-2">
      <Button size="sm" disabled={busy} onClick={() => setMethod('sign_in')}>Sign in with Google (subscription)</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => setMethod('key')}>Use a Gemini API key</Button>
    </div>}
    {method === 'sign_in' && <div className="space-y-2">
      <p className="text-xs text-muted-foreground">Sign in with the official CLI in your own sandbox. Your saved sign-in is encrypted.</p>
      {!login ? <Button size="sm" disabled={busy} onClick={() => {
        const browser = prepareSignInWindow();
        void run(async () => {
          try {
            const next = await api.cloudProviders.startAntigravitySignIn(workspaceId, accountId);
            pending.current = next.loginId; setLogin(next);
            await browser.open(next.url);
          } catch (err) { browser.close(); throw err; }
        });
      }}>{accountId ? 'Reconnect Antigravity' : 'Sign in to Google Antigravity'}</Button> : <>
        <a href={login.url} target="_blank" rel="noopener noreferrer" className="block break-all text-xs underline">{login.url}</a>
        <Input label="Code from Google" aria-label="Code from Google" value={code} onChange={(e) => setCode(e.target.value)} disabled={busy} />
        <Button size="sm" disabled={busy || !code.trim()} onClick={() => void run(async () => {
          const result = await api.cloudProviders.completeAntigravitySignIn(workspaceId, login.loginId, code.trim());
          pending.current = null; setLogin(null); setCode(''); await connected(result.accountId);
        })}>Finish sign-in</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
          await api.cloudProviders.cancelAntigravitySignIn(workspaceId, login.loginId);
          pending.current = null; setLogin(null); setCode('');
        })}>Cancel</Button>
      </>}
    </div>}
    {method === 'key' && !accountId && <div className="space-y-2">
      <Input label="Gemini API key" aria-label="Gemini API key" type="password" value={key} onChange={(e) => setKey(e.target.value)} disabled={busy} />
      <Button size="sm" variant="outline" disabled={busy || !key.trim()} onClick={() => void run(async () => {
        const added = await api.cloudProviders.fleetAccounts.add(workspaceId, 'antigravity', 'gemini_key', key.trim());
        setKey(''); await connected(added.id);
      })}>Connect Gemini API key</Button>
    </div>}
    {!accountId && method && !login && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setMethod(null); setError(null); }}>Back</Button>}
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>;
}
