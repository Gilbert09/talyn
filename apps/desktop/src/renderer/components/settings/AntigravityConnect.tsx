import type { AntigravityLoginStatus } from '@talyn/shared';
import { Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../lib/api';
import { prepareSignInWindow } from '../../lib/openExternal';
import { useWorkspaceStore } from '../../stores/workspace';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

export function AntigravityConnect({ workspaceId, accountId, onConnected, onChanged }: {
  workspaceId: string; accountId?: string; onConnected?: (accountId: string) => Promise<void>; onChanged?: () => Promise<void>;
}) {
  const enabled = useWorkspaceStore((s) => s.features?.antigravity === true);
  const [login, setLogin] = useState<(AntigravityLoginStatus & { loginId: string }) | null>(null);
  const pending = useRef<string | null>(null);
  const [code, setCode] = useState('');
  const [key, setKey] = useState('');
  const [method, setMethod] = useState<'sign_in' | 'key' | null>(accountId ? 'sign_in' : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const mounted = useRef(true);
  const browser = useRef<ReturnType<typeof prepareSignInWindow> | null>(null);
  const opened = useRef(false);
  const connected = async (id: string) => { await onConnected?.(id); await onChanged?.(); };
  const onDone = useRef(connected);
  onDone.current = connected;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      browser.current?.close();
      if (pending.current) void api.cloudProviders.cancelAntigravitySignIn(workspaceId, pending.current).catch(() => undefined);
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
        const status = await api.cloudProviders.antigravitySignInStatus(workspaceId, loginId);
        if (stopped || pending.current !== loginId) return;
        if (status.stage === 'connected' && status.accountId) {
          pending.current = null; setLogin(null); setCode('');
          await onDone.current(status.accountId);
          return;
        }
        if (status.stage === 'failed' || status.stage === 'canceled') {
          pending.current = null; setLogin(null); browser.current?.close();
          if (status.stage === 'failed') setError(status.error ?? 'Sign-in failed. Start again.');
          return;
        }
        setLogin({ ...status, loginId });
        if (status.stage === 'ready' && status.url && !opened.current) {
          opened.current = true;
          await browser.current?.open(status.url);
        }
      } catch (err) {
        if (!stopped && err instanceof ApiError && [403, 404].includes(err.status)) {
          pending.current = null; setLogin(null); browser.current?.close();
        }
        if (!stopped) setError(err instanceof Error ? err.message : 'Could not check sign-in.');
      }
      if (!stopped && pending.current === loginId) timer = setTimeout(() => void poll(), 1000);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [workspaceId, login?.loginId, login?.stage]);
  const working = busy || Boolean(login && login.stage !== 'ready');
  const stageText = login ? {
    starting_box: 'Starting a secure sandbox…', starting_cli: 'Starting the Antigravity CLI…',
    waiting_for_url: 'Waiting for the sign-in link…', saving: 'Saving your sign-in…',
    ready: '', connected: '', failed: '', canceled: '',
  }[login.stage] : 'Starting a secure sandbox…';
  if (!enabled) return null;
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await action(); } catch (err) { setError(err instanceof Error ? err.message : 'Connection failed.'); }
    finally { setBusy(false); }
  };
  const startSignIn = () => {
    browser.current = prepareSignInWindow(); opened.current = false; setElapsed(0);
    void run(async () => {
      try {
        const next = await api.cloudProviders.startAntigravitySignIn(workspaceId, accountId);
        if (!mounted.current) {
          await api.cloudProviders.cancelAntigravitySignIn(workspaceId, next.loginId);
          return;
        }
        pending.current = next.loginId; setLogin({ ...next, startedAt: Date.now() });
      } catch (err) { browser.current?.close(); throw err; }
    });
  };
  return <div className="space-y-2">
    {!method && <div className="flex gap-2">
      <Button size="sm" disabled={busy} onClick={() => { setMethod('sign_in'); startSignIn(); }}>Sign in with Google (subscription)</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => setMethod('key')}>Use a Gemini API key</Button>
    </div>}
    {method === 'sign_in' && <div className="space-y-2">
      <p className="text-xs text-muted-foreground">Sign in with the official CLI in your own sandbox. Your saved sign-in is encrypted.</p>
      {!login && (accountId || error) && <Button size="sm" disabled={working} onClick={startSignIn}>{working ? 'Starting…' : accountId ? 'Reconnect Antigravity' : 'Try again'}</Button>}
      {working && <div role="status" className="flex items-center gap-2 text-xs">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        <span>{stageText} {elapsed}s</span>
      </div>}
      {login && login.stage !== 'ready' && <Button size="sm" disabled>{login.stage === 'saving' ? 'Saving…' : 'Starting…'}</Button>}
      {login?.stage === 'ready' && login.url && <>
        <a href={login.url} target="_blank" rel="noopener noreferrer" className="block break-all text-xs underline">{login.url}</a>
        <Input label="Code from Google" aria-label="Code from Google" value={code} onChange={(e) => setCode(e.target.value)} disabled={busy} />
        <Button size="sm" disabled={busy || !code.trim()} onClick={() => void run(async () => {
          const result = await api.cloudProviders.completeAntigravitySignIn(workspaceId, login.loginId, code.trim());
          if (pending.current === login.loginId) { setLogin({ ...login, ...result }); setCode(''); }
        })}>Finish sign-in</Button>
      </>}
      {login && <Button size="sm" variant="ghost" onClick={() => void run(async () => {
        await api.cloudProviders.cancelAntigravitySignIn(workspaceId, login.loginId);
        pending.current = null; setLogin(null); setCode(''); browser.current?.close();
      })}>Cancel</Button>}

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
