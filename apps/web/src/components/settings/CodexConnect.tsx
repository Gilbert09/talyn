import { useCallback, useEffect, useRef, useState } from 'react';
import type { CodexDeviceSignIn, FleetAgent } from '@talyn/shared';
import { api } from '../../lib/api';
import { trackEvent } from '../../lib/analytics';
import { errorCode, useMarkSignInWaiting, useSignInAbandon } from '../../lib/signInFunnel';
import { Button, buttonVariants } from '../ui/button';

const AGENT: FleetAgent = 'codex';

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Could not start the ChatGPT sign-in.';
}

function countdown(expiresAt: string, now: number): string {
  const left = Math.max(0, Math.round((Date.parse(expiresAt) - now) / 1000));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}

/** True when `pending` belongs to this target: a reconnect of `accountId`, or a new account. */
export function codexPendingFor(pending: CodexDeviceSignIn | null | undefined, accountId?: string): CodexDeviceSignIn | null {
  if (!pending || Date.parse(pending.expiresAt) <= Date.now()) return null;
  return (pending.accountId ?? null) === (accountId ?? null) ? pending : null;
}

/**
 * The ChatGPT device-code sign-in. The user types the code on auth.openai.com
 * and this polls the server at the interval OpenAI asked for. The sign-in
 * lives on the server, so a reload shows the same code again.
 */
type StepProps = {
  workspaceId: string;
  /** Reconnect this account. */
  accountId?: string;
  /** Add a new account rather than replacing the first sign-in. */
  newAccount?: boolean;
  /** The live sign-in for this target, from the accounts list. */
  pending?: CodexDeviceSignIn | null;
  autoStart?: boolean;
  startLabel?: string;
  onConnected: (accountId?: string) => void | Promise<void>;
  onCancel?: () => void;
};

/** Keyed by workspace: a sign-in belongs to one workspace and must not follow a switch. */
export function CodexDeviceSignInStep(props: StepProps) {
  return <DeviceSignInStep key={props.workspaceId} {...props} />;
}

function DeviceSignInStep({ workspaceId, accountId, newAccount, pending, autoStart = false, startLabel = 'Sign in with ChatGPT', onConnected, onCancel }: StepProps) {
  const [session, setSession] = useState<CodexDeviceSignIn | null>(null);
  const [ended, setEnded] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [dismissed, setDismissed] = useState<string | null>(null);
  const funnel = useSignInAbandon();
  const polling = useRef(false);
  const finished = useRef(false);
  useMarkSignInWaiting(`codex-device-${accountId ?? 'new'}`, session !== null);

  // Pick up a sign-in started before a reload or in another window.
  useEffect(() => {
    if (session || !pending || pending.pollId === dismissed) return;
    setSession(pending);
    if (!funnel.active()) funnel.begin(AGENT, 'codex_device', { resumed: true });
  }, [pending, session, dismissed, funnel]);

  const start = useCallback(async (restart: boolean) => {
    setBusy(true);
    setError(null);
    setEnded(null);
    trackEvent('cloud_provider_signin_started', { provider: 'selfhosted', agent: AGENT, method: 'codex_device' });
    funnel.begin(AGENT, 'codex_device');
    try {
      const started = await api.cloudProviders.startCodexDeviceSignIn(workspaceId, {
        ...(accountId ? { accountId } : {}),
        ...(newAccount ? { newAccount: true } : {}),
        ...(restart ? { restart: true } : {}),
      });
      finished.current = false;
      setSession(started);
    } catch (e) {
      funnel.end();
      trackEvent('cloud_provider_connect_failed', { provider: 'selfhosted', agent: AGENT, stage: 'start', error: message(e).slice(0, 200), error_code: errorCode(e) });
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }, [workspaceId, accountId, newAccount, funnel]);

  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoStart || autoStarted.current || pending) return;
    autoStarted.current = true;
    void start(false);
  }, [autoStart, pending, start]);

  const poll = useCallback(async () => {
    if (!session || polling.current || finished.current) return;
    polling.current = true;
    try {
      const result = await api.cloudProviders.pollCodexDeviceSignIn(workspaceId, session.pollId);
      if (result.status === 'pending') {
        // OpenAI asked to slow down: poll at the new interval.
        if (result.intervalSec && result.intervalSec !== session.intervalSec) setSession({ ...session, intervalSec: result.intervalSec });
        return;
      }
      finished.current = true;
      setSession(null);
      setDismissed(session.pollId);
      if (result.status === 'complete') {
        funnel.end();
        trackEvent('cloud_provider_connected', { provider: 'selfhosted', agent: AGENT });
        await onConnected(result.accountId);
        return;
      }
      if (result.status === 'expired') funnel.abandon('timeout');
      else {
        funnel.end();
        trackEvent('cloud_provider_connect_failed', { provider: 'selfhosted', agent: AGENT, stage: 'finish', error: (result.error ?? result.status).slice(0, 200), error_code: result.status });
      }
      setEnded(result.status === 'expired' ? 'The code expired.' : result.error ?? 'The sign-in did not finish.');
    } catch {
      // A failed request is retried on the next tick. The code is still good.
    } finally {
      polling.current = false;
    }
  }, [session, workspaceId, funnel, onConnected]);

  // Poll at the interval OpenAI asked for while the page is visible, and at
  // once when the user comes back from the ChatGPT tab.
  useEffect(() => {
    if (!session) return undefined;
    const tick = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void poll();
    }, Math.max(1, session.intervalSec) * 1000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      window.clearInterval(tick);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [session, poll]);

  const copy = async () => {
    if (!session) return;
    try {
      await navigator.clipboard.writeText(session.userCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  const cancel = () => {
    funnel.abandon('cancel');
    if (session) {
      setDismissed(session.pollId);
      void api.cloudProviders.cancelCodexDeviceSignIn(workspaceId, session.pollId).catch(() => undefined);
    }
    setSession(null);
    setEnded(null);
    setError(null);
    onCancel?.();
  };

  const deviceHint = <p className="text-xs text-muted-foreground">
    If ChatGPT says device sign-in is off, turn on device code login in ChatGPT settings, then try again.
  </p>;

  if (!session) {
    return <div className="space-y-2" data-testid="codex-device-start">
      {ended || error
        ? <>
          <p role="alert" className="text-xs text-destructive">{ended ?? error}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => void start(true)}>Try again</Button>
            {onCancel && <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>Cancel</Button>}
          </div>
          {deviceHint}
        </>
        : <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy} onClick={() => void start(false)}>{busy ? 'Starting...' : startLabel}</Button>
          {onCancel && <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>Cancel</Button>}
        </div>}
    </div>;
  }

  const expired = Date.parse(session.expiresAt) <= now;
  return <div className="space-y-2" data-testid="codex-device-step">
    <p className="text-xs text-muted-foreground">Open ChatGPT and enter this code:</p>
    <div className="flex items-center gap-2">
      <code aria-label="ChatGPT sign-in code" className="rounded-md border bg-muted px-3 py-1.5 font-mono text-xl font-semibold tracking-widest">{session.userCode}</code>
      <Button size="sm" variant="outline" onClick={() => void copy()}>{copied ? 'Copied' : 'Copy'}</Button>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <a href={session.verificationUrl} target="_blank" rel="noopener noreferrer" className={buttonVariants({ size: 'sm' })} onClick={() => funnel.tabOpened(true)}>Open ChatGPT</a>
      <Button size="sm" variant="ghost" onClick={cancel}>Cancel</Button>
      <span className="text-xs text-muted-foreground" role="timer">
        {expired ? 'The code expired.' : `Code expires in ${countdown(session.expiresAt, now)}`}
      </span>
    </div>
    <p className="text-xs text-muted-foreground">Only enter this code on auth.openai.com. Never share it.</p>
    {deviceHint}
    <p className="text-xs text-muted-foreground">Talyn connects your account when you approve it. Keep this page open.</p>
  </div>;
}
