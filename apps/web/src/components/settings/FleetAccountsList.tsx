import { AntigravityConnect } from './AntigravityConnect';
import { useWorkspaceStore } from '../../stores/workspace';
import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, RefreshCw, Trash2 } from 'lucide-react';
import type { ClaudePendingSignIn, CodexDeviceSignIn, FleetAccountView, FleetAgent } from '@talyn/shared';
import { CodexDeviceSignInStep, codexPendingFor } from './CodexConnect';
import { ApiError, api } from '../../lib/api';
import { trackEvent } from '../../lib/analytics';
import { errorCode, useMarkSignInWaiting, useSignInAbandon, type SignInAbandon } from '../../lib/signInFunnel';
import { prepareSignInWindow } from '../../lib/openExternal';
import { FleetAgentMark } from '../../lib/providerMeta';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

type Account = FleetAccountView;

function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === 'multi_account_disabled') {
    return 'Adding more accounts is turned off for this workspace.';
  }
  return error instanceof Error ? error.message : 'Could not update the account';
}

type ConnectMethod = 'claude_oauth' | 'codex_paste' | 'codex_oauth' | 'claude_api_key' | 'codex_api_key';
type ConnectStage = 'start' | 'finish' | 'save' | 'parse';

function trackStarted(agent: FleetAgent, method: ConnectMethod, funnel: SignInAbandon) {
  trackEvent('cloud_provider_signin_started', { provider: 'selfhosted', agent, method });
  funnel.begin(agent, method);
}

function trackConnected(agent: FleetAgent, funnel: SignInAbandon) {
  funnel.end();
  trackEvent('cloud_provider_connected', { provider: 'selfhosted', agent });
}

// Report a failed connect attempt, then rethrow so `run` still shows the error.
async function trackFailure<T>(agent: FleetAgent, stage: ConnectStage, funnel: SignInAbandon, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (e) {
    funnel.end();
    trackEvent('cloud_provider_connect_failed', { provider: 'selfhosted', agent, stage, error: errorMessage(e).slice(0, 200), error_code: errorCode(e) });
    throw e;
  }
}

function formatTimeAt(iso: string, action: string, now = new Date()): string {
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return `${action} at an unknown time`;

  // Always with minutes: an hour alone ("22") read as a date.
  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(instant);
  const localDay = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const daysAway = (localDay(instant) - localDay(now)) / 86_400_000;
  if (daysAway === 0) return `${action} today at ${time}`;
  if (daysAway === 1) return `${action} tomorrow at ${time}`;

  const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(instant);
  if (daysAway > 1 && daysAway <= 6) return `${action} ${weekday} at ${time}`;

  const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }).format(instant);
  return `${action} ${weekday} ${date} at ${time}`;
}

export function formatResetAt(iso: string, now = new Date()): string {
  return formatTimeAt(iso, 'resets', now);
}

export function formatRetryAt(iso: string, now = new Date()): string {
  return formatTimeAt(iso, 'can retry', now);
}

function updatedTime(value: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000));
  if (!Number.isFinite(seconds)) return 'unknown';
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

function kindLabel(kind: Account['kind']): string {
  if (kind === 'claude_oauth') return 'Claude subscription';
  if (kind === 'codex_oauth') return 'ChatGPT subscription';
  if (kind === 'antigravity_login') return 'Google Antigravity subscription';
  if (kind === 'gemini_key') return 'Gemini API key';
  return 'API key';
}

type UsageWindow = Extract<NonNullable<Account['usage']>, { windows: unknown }>['windows'][number];

function UsageWindowRow({ window, switchAtPercent }: {
  window: UsageWindow;
  switchAtPercent: number;
}) {
  const color = window.usedPercent >= switchAtPercent ? 'bg-destructive'
    : window.usedPercent >= switchAtPercent - 10 ? 'bg-warning' : 'bg-primary';
  return <div className="text-xs">
    <div className="flex justify-between gap-2">
      <span>{window.label}</span>
      <span>{window.usedPercent}%{window.resetsAt ? ` · ${formatResetAt(window.resetsAt)}` : ''}</span>
    </div>
    <div role="progressbar" aria-label={`${window.label} usage`} aria-valuenow={window.usedPercent} aria-valuemin={0} aria-valuemax={100} className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted">
      <div className={`h-full ${color}`} style={{ width: `${Math.max(0, Math.min(100, window.usedPercent))}%` }} />
    </div>
  </div>;
}

export function codexConfig(pasted: string) {
  let parsed: { tokens?: { access_token?: string; refresh_token?: string; account_id?: string } };
  try {
    parsed = JSON.parse(pasted);
  } catch {
    throw new Error('Paste valid JSON from ~/.codex/auth.json.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Paste valid JSON from ~/.codex/auth.json.');
  }
  const tokens = parsed.tokens ?? (parsed as { access_token?: string; refresh_token?: string; account_id?: string });
  if (!tokens.access_token || !tokens.refresh_token) {
    throw new Error('The JSON needs access_token and refresh_token. Run `codex login` first.');
  }
  return {
    codexAccessToken: tokens.access_token,
    codexRefreshToken: tokens.refresh_token,
    ...(tokens.account_id ? { codexAccountId: tokens.account_id } : {}),
  };
}

/** The `codex login` paste, kept for users whose device sign-in will not work. */
function CodexAuthJsonPaste({ inputLabel, busy, onSave }: { inputLabel: string; busy: boolean; onSave: (json: string) => Promise<void> }) {
  const [authJson, setAuthJson] = useState('');
  return <details className="text-xs" data-testid="codex-auth-json">
    <summary className="cursor-pointer text-muted-foreground">Advanced: paste auth.json from the Codex CLI</summary>
    <div className="mt-2 space-y-2">
      <p className="text-muted-foreground">Run `codex login`, then paste ~/.codex/auth.json.</p>
      <textarea aria-label={inputLabel} value={authJson} onChange={(e) => setAuthJson(e.target.value)} className="w-full rounded-md border border-input bg-background p-2 text-xs" rows={3} disabled={busy} />
      <Button size="sm" variant="outline" disabled={busy || !authJson.trim()} onClick={() => void onSave(authJson)}>Save sign-in</Button>
    </div>
  </details>;
}

function canReadClipboard(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function';
}

/**
 * The step after the Claude tab opened. Its state lives on the server, so it
 * comes back after the dialog closes, the page reloads or the row remounts.
 */
export function ClaudeCodeStep({ workspaceId, inputLabel, signInUrl, blocked, busy, failed, onFinish, onRestart, onCancel }: {
  workspaceId: string;
  inputLabel: string;
  /** The URL this tab already opened, when it did. */
  signInUrl: string | null;
  /** The browser blocked the sign-in tab. */
  blocked: boolean;
  busy: boolean;
  /** The last attempt failed, so offer a fresh sign-in. */
  failed: boolean;
  onFinish: (code: string) => void;
  onRestart: () => void;
  onCancel: () => void;
}) {
  const [code, setCode] = useState('');
  const [url, setUrl] = useState<string | null>(signInUrl);
  const [wasBlocked, setWasBlocked] = useState(blocked);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => { if (signInUrl) setUrl(signInUrl); }, [signInUrl]);
  useEffect(() => { setWasBlocked(blocked); }, [blocked]);

  // No URL in this tab yet (a reload, or the dialog was closed): ask the
  // server for the live one. Reserve the tab first so the browser allows it.
  const reopen = async () => {
    setNote(null);
    const browser = prepareSignInWindow();
    try {
      const { url: live } = await api.cloudProviders.claudeSignInPending(workspaceId);
      setUrl(live);
      if (!(await browser.open(live))) setWasBlocked(true);
    } catch (e) {
      browser.close();
      setNote(errorCode(e) === 'signin_not_found' ? 'This sign-in has ended. Select Start over.' : errorMessage(e));
    }
  };

  const paste = async () => {
    setNote(null);
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) setCode(text);
      else setNote('The clipboard is empty. Copy the code from the Claude tab first.');
    } catch {
      setNote('Could not read the clipboard. Paste the code into the box.');
    }
  };

  const linkClass = 'font-medium text-foreground underline underline-offset-2';
  return <div className="space-y-2" data-testid="claude-code-step">
    <ol className="list-decimal space-y-0.5 pl-4 text-xs text-muted-foreground">
      <li>Approve Talyn in the Claude tab.</li>
      <li>Copy the code that Anthropic shows you.</li>
      <li>Paste the code here and select Finish sign-in.</li>
    </ol>
    <p className="text-xs text-muted-foreground">
      {wasBlocked && 'Your browser blocked the sign-in tab. '}
      {url
        ? <a href={url} target="_blank" rel="noopener noreferrer" className={linkClass}>Open the sign-in page again</a>
        : <button type="button" className={linkClass} onClick={() => void reopen()}>Open the sign-in page again</button>}
    </p>
    <div className="flex gap-2">
      <Input aria-label={inputLabel} placeholder="Paste the code" value={code} onChange={(e) => setCode(e.target.value)} disabled={busy} />
      {canReadClipboard() && <Button size="sm" variant="outline" disabled={busy} onClick={() => void paste()}>Paste</Button>}
    </div>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" disabled={busy || !code.trim()} onClick={() => onFinish(code)}>Finish sign-in</Button>
      {failed && <Button size="sm" variant="outline" disabled={busy} onClick={onRestart}>Start over</Button>}
      <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
    </div>
    {note && <p role="status" className="text-xs text-muted-foreground">{note}</p>}
  </div>;
}

interface ClaudeSignInOpened { url: string; blocked: boolean; signInId?: string }

/** Cancel only the sign-in this view started or resumed. Without its id there is nothing safe to cancel. */
async function cancelClaudeSignIn(workspaceId: string, signInId: string | undefined): Promise<void> {
  if (signInId) await api.cloudProviders.cancelClaudeSignIn(workspaceId, signInId).catch(() => undefined);
}

/** Starts a Claude sign-in in a tab reserved before the await. Safari and Firefox block a popup opened after it. */
async function openClaudeSignIn(
  agent: FleetAgent,
  funnel: SignInAbandon,
  start: () => Promise<{ url: string; signInId?: string }>,
): Promise<ClaudeSignInOpened> {
  const browser = prepareSignInWindow();
  try {
    return await trackFailure(agent, 'start', funnel, async () => {
      const { url, signInId } = await start();
      const opened = await browser.open(url);
      funnel.tabOpened(opened);
      return { url, blocked: !opened, ...(signInId ? { signInId } : {}) };
    });
  } catch (e) {
    browser.close();
    throw e;
  }
}

export function FleetAccountRow({
  account, active, switchAtPercent, index, ids, workspaceId, onChanged, naming = false, onNamed, claudePending = null, codexPending = null,
}: {
  account: Account;
  active: boolean;
  switchAtPercent: number;
  index: number;
  ids: string[];
  workspaceId: string;
  onChanged: () => Promise<void>;
  /** The account was just connected: open its name field. */
  naming?: boolean;
  onNamed?: () => void;
  /** The live Claude sign-in, from the accounts list. */
  claudePending?: ClaudePendingSignIn | null;
  /** The live ChatGPT device sign-in, from the accounts list. */
  codexPending?: CodexDeviceSignIn | null;
}) {
  const [renaming, setRenaming] = useState(naming);
  const [label, setLabel] = useState(account.label);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [antigravityReconnect, setAntigravityReconnect] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const funnel = useSignInAbandon();
  const [codeStep, setCodeStep] = useState(false);
  const [signIn, setSignIn] = useState<ClaudeSignInOpened | null>(null);
  const [cancelledPending, setCancelledPending] = useState<string | null>(null);
  const [codexStep, setCodexStep] = useState(false);
  const [cancelledCodex, setCancelledCodex] = useState<string | null>(null);
  const livePending = account.kind === 'codex_oauth' ? codexPendingFor(codexPending, account.id) : null;
  const resumedCodex = livePending && livePending.pollId !== cancelledCodex ? livePending : null;
  const [usageExpanded, setUsageExpanded] = useState(false);
  const showUsage = account.kind !== 'gemini_key';
  const canRefreshUsage = account.agent !== 'antigravity' || (showUsage && !account.needsReauth);
  const windows = account.usage && 'windows' in account.usage ? account.usage.windows : [];
  const resumedPending = account.kind === 'claude_oauth' && claudePending?.accountId === account.id && claudePending.expiresAt !== cancelledPending
    ? claudePending : null;
  const awaitingCode = codeStep || resumedPending !== null;
  useMarkSignInWaiting(`claude-account-${account.id}`, awaitingCode);
  useEffect(() => {
    if (resumedPending && !funnel.active()) funnel.begin(account.agent, 'claude_oauth', { resumed: true });
  }, [resumedPending, funnel, account.agent]);
  const summaryWindow = windows.find((window) => window.key === 'weekly_all')
    ?? windows.find((window) => window.label.toLowerCase() === 'weekly' && !window.key.includes('scoped') && !window.key.includes(':'))
    ?? windows.reduce<UsageWindow | null>((highest, window) => !highest || window.usedPercent > highest.usedPercent ? window : highest, null);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const move = (direction: -1 | 1) => {
    const next = [...ids];
    [next[index], next[index + direction]] = [next[index + direction], next[index]];
    void run(() => api.cloudProviders.fleetAccounts.reorder(workspaceId, account.agent, next));
  };

  const saveLabel = () => {
    const trimmed = label.trim();
    if (!trimmed) {
      setError('Enter an account name.');
      return;
    }
    if (trimmed === account.label) {
      setRenaming(false);
      onNamed?.();
      return;
    }
    void run(async () => {
      await api.cloudProviders.fleetAccounts.rename(account.id, trimmed);
      setRenaming(false);
      onNamed?.();
    });
  };

  const cancelRename = () => {
    setRenaming(false);
    setLabel(account.label);
    setError(null);
    onNamed?.();
  };

  const reconnect = async (restart = false) => {
    if (account.kind === 'claude_oauth') {
      trackStarted(account.agent, 'claude_oauth', funnel);
      const opening = openClaudeSignIn(account.agent, funnel, () =>
        api.cloudProviders.startClaudeSignIn(workspaceId, { accountId: account.id, ...(restart ? { restart: true } : {}) }));
      await run(async () => {
        setSignIn(await opening);
        setCodeStep(true);
      });
    } else if (account.kind === 'antigravity_login') {
      setAntigravityReconnect(true);
    } else if (account.kind === 'codex_oauth') {
      setCodexStep(true);
    }
  };

  return (
    <div className="rounded-md border px-2 py-1.5 space-y-1" data-testid={`fleet-account-${account.id}`}>
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
        {renaming ? (
          <Input
            className="h-6 min-w-0"
            aria-label={`Name for ${account.label}`}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') saveLabel();
              if (e.key === 'Escape') cancelRename();
            }}
            onFocus={(e) => { if (naming) e.currentTarget.select(); }}
            autoFocus
            disabled={busy}
          />
        ) : (
          <button type="button" className="truncate text-xs font-medium hover:underline" onClick={() => setRenaming(true)}>
            {account.label}
          </button>
        )}
        {account.label.toLowerCase() !== kindLabel(account.kind).toLowerCase() && <span className="text-xs text-muted-foreground">{kindLabel(account.kind)}</span>}
        {active && <Badge variant="secondary">Active</Badge>}
        {account.needsReauth ? <Badge variant="destructive">Reconnect needed</Badge>
          : account.held ? <Badge variant="secondary">Limit reached{account.held.until ? `, ${formatRetryAt(account.held.until)}` : ''}</Badge>
            : account.over ? <Badge variant="destructive">{switchAtPercent === 100 ? 'Limit reached' : `Over ${switchAtPercent}%`}</Badge> : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {account.needsReauth && (account.kind === 'claude_oauth' || account.kind === 'codex_oauth' || account.kind === 'antigravity_login') && <Button size="sm" variant="outline" className="h-6" disabled={busy} onClick={() => void reconnect()}>Reconnect</Button>}
          {canRefreshUsage && <Button size="icon" variant="ghost" className="h-6 w-6" title="Refresh usage" aria-label={`Refresh ${account.label} usage`} disabled={busy} onClick={() => void run(() => api.cloudProviders.fleetAccounts.refreshUsage(account.id))}><RefreshCw className="h-3.5 w-3.5" /></Button>}
          <Button size="icon" variant="ghost" className="h-6 w-6" title="Move up" aria-label={`Move ${account.label} up`} disabled={busy || index === 0} onClick={() => move(-1)}><ArrowUp className="h-3.5 w-3.5" /></Button>
          <Button size="icon" variant="ghost" className="h-6 w-6" title="Move down" aria-label={`Move ${account.label} down`} disabled={busy || index === ids.length - 1} onClick={() => move(1)}><ArrowDown className="h-3.5 w-3.5" /></Button>
          <Button size="icon" variant="ghost" className="h-6 w-6" title="Remove" aria-label={`Remove ${account.label}`} disabled={busy} onClick={() => setConfirmRemove(true)}><Trash2 className="h-3.5 w-3.5" /></Button>
        </div>
      </div>
      {renaming && <div className="flex flex-wrap items-center gap-2 text-xs">
        {naming && <span className="text-muted-foreground">Connected. Give this account a name, or keep this one.</span>}
        <Button size="sm" className="h-6" disabled={busy || !label.trim()} onClick={saveLabel}>Save</Button>
        <Button size="sm" variant="ghost" className="h-6" disabled={busy} onClick={cancelRename}>{naming ? 'Skip' : 'Cancel'}</Button>
      </div>}
      {showUsage && <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">
          {account.kind === 'anthropic_key' || account.kind === 'openai_key' ? 'No usage data for API keys'
            : summaryWindow ? `${summaryWindow.label} ${summaryWindow.usedPercent}%${summaryWindow.resetsAt ? ` · ${formatResetAt(summaryWindow.resetsAt)}` : ''}`
              : account.usage && 'error' in account.usage ? `Usage unavailable: ${account.usage.error}` : 'Usage not checked yet'}
          {' · Updated '}{account.usage ? updatedTime(account.usage.fetchedAt) : 'never'}
        </span>
        {windows.length > 0 && <Button size="sm" variant="ghost" aria-expanded={usageExpanded} onClick={() => setUsageExpanded((expanded) => !expanded)} className="h-5 shrink-0 gap-0.5 px-1 text-xs">
          {usageExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          Usage
        </Button>}
      </div>}
      {showUsage && usageExpanded && <div className="space-y-2 pt-1">{windows.map((window) => <UsageWindowRow key={window.key} window={window} switchAtPercent={account.kind === 'antigravity_login' ? 100 : switchAtPercent} />)}</div>}
      {awaitingCode && <ClaudeCodeStep
        workspaceId={workspaceId}
        inputLabel={`Code for ${account.label}`}
        signInUrl={signIn?.url ?? null}
        blocked={signIn?.blocked ?? false}
        busy={busy}
        failed={Boolean(error)}
        onFinish={(code) => void run(async () => {
          await trackFailure(account.agent, 'finish', funnel, () => api.cloudProviders.completeClaudeSignIn(workspaceId, code, { accountId: account.id }));
          trackConnected(account.agent, funnel);
          setCodeStep(false);
          setSignIn(null);
        })}
        onRestart={() => void reconnect(true)}
        onCancel={() => void run(async () => {
          funnel.abandon('cancel');
          setCodeStep(false);
          const id = signIn?.signInId ?? resumedPending?.signInId;
          setSignIn(null);
          if (claudePending) setCancelledPending(claudePending.expiresAt);
          await cancelClaudeSignIn(workspaceId, id);
        })}
      />}
      {(codexStep || resumedCodex) && <div className="space-y-2">
        <CodexDeviceSignInStep
          workspaceId={workspaceId}
          accountId={account.id}
          pending={resumedCodex}
          autoStart={codexStep}
          onConnected={async () => { setCodexStep(false); await onChanged(); }}
          onCancel={() => { setCodexStep(false); if (livePending) setCancelledCodex(livePending.pollId); }}
        />
        <CodexAuthJsonPaste inputLabel={`Codex auth JSON for ${account.label}`} busy={busy} onSave={(json) => run(async () => { trackStarted(account.agent, 'codex_paste', funnel); const config = await trackFailure(account.agent, 'parse', funnel, async () => codexConfig(json)); await trackFailure(account.agent, 'save', funnel, () => api.cloudProviders.saveConfig('selfhosted', workspaceId, config, { codexFleetAccountId: account.id })); trackConnected(account.agent, funnel); setCodexStep(false); })} />
      </div>}
      {antigravityReconnect && <div className="rounded-md border p-2.5 space-y-2">
        <AntigravityConnect workspaceId={workspaceId} accountId={account.id} onConnected={async () => { await onChanged(); setAntigravityReconnect(false); }} />
        <Button size="sm" variant="ghost" onClick={() => setAntigravityReconnect(false)}>Close</Button>
      </div>}
      {confirmRemove && <div className="flex items-center gap-2 text-xs">
        <span>Remove {account.label}?</span>
        <Button size="sm" variant="destructive" disabled={busy} onClick={() => void run(() => api.cloudProviders.fleetAccounts.remove(account.id))}>Remove</Button>
        <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(false)}>Cancel</Button>
      </div>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

export function FleetAccountsList({ agent, workspaceId, accounts, activeId, switchAtPercent, onChanged, claudePending = null, codexPending = null, startWithKey = false }: {
  agent: FleetAgent;
  workspaceId: string;
  accounts: Account[];
  activeId: string | null;
  switchAtPercent: number;
  onChanged: () => Promise<void>;
  /** The live Claude sign-in, from the accounts list. */
  claudePending?: ClaudePendingSignIn | null;
  /** The live ChatGPT device sign-in, from the accounts list. */
  codexPending?: CodexDeviceSignIn | null;
  /** Open on the API key form. */
  startWithKey?: boolean;
}) {
  const ordered = [...accounts].sort((a, b) => a.priority - b.priority);
  const ids = ordered.map((account) => account.id);
  const agentLabel = agent === 'antigravity' ? 'Google Antigravity' : agent === 'claude' ? 'Claude' : 'Codex';
  const enabled = useWorkspaceStore((state) => state.features?.antigravity === true);
  const [adding, setAdding] = useState(startWithKey);
  const [namingId, setNamingId] = useState<string | null>(null);
  const [method, setMethod] = useState<'sign_in' | 'key' | null>(startWithKey ? 'key' : null);
  const [key, setKey] = useState('');
  const [codeStep, setCodeStep] = useState(false);
  // A device sign-in that adds an account (or writes the first one), live on the server.
  const [cancelledCodex, setCancelledCodex] = useState<string | null>(null);
  const codexLive = agent === 'codex' ? codexPendingFor(codexPending) : null;
  const codexNewPending = codexLive && codexLive.pollId !== cancelledCodex ? codexLive : null;
  const [signIn, setSignIn] = useState<ClaudeSignInOpened | null>(null);
  const [cancelledPending, setCancelledPending] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const funnel = useSignInAbandon();
  // A sign-in that adds an account, still waiting for its code on the server.
  const resumedPending = agent === 'claude' && claudePending && !claudePending.accountId && claudePending.expiresAt !== cancelledPending
    ? claudePending : null;
  const claudeAwaiting = agent === 'claude' && ((method === 'sign_in' && codeStep) || resumedPending !== null);
  useMarkSignInWaiting(`claude-new-${workspaceId}`, claudeAwaiting);
  useEffect(() => {
    if (resumedPending && !funnel.active()) funnel.begin('claude', 'claude_oauth', { resumed: true });
  }, [resumedPending, funnel]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  // The server names a new account. Its row then asks for a better name.
  const done = async (accountId?: string) => {
    if (accountId) setNamingId(accountId);
    await onChanged();
    setAdding(false);
    setMethod(null);
    setKey('');
    setCodeStep(false);
    setSignIn(null);
  };

  const startSignIn = (restart = false) => {
    if (agent === 'claude') trackStarted(agent, 'claude_oauth', funnel);
    const opening = agent === 'claude'
      ? openClaudeSignIn(agent, funnel, () => api.cloudProviders.startClaudeSignIn(workspaceId, { newAccount: true, ...(restart ? { restart: true } : {}) }))
      : null;
    setMethod('sign_in');
    void run(async () => {
      try {
        if (opening) setSignIn(await opening);
        setCodeStep(true);
      } catch (e) {
        if (!restart) setMethod(null);
        throw e;
      }
    });
  };

  const finishClaude = (code: string) => void run(async () => {
    const options = resumedPending && !resumedPending.newAccount ? {} : { newAccount: true };
    const result = await trackFailure(agent, 'finish', funnel, () => api.cloudProviders.completeClaudeSignIn(workspaceId, code, options));
    trackConnected(agent, funnel);
    await done(result.accountId);
  });

  const cancelClaude = () => void run(async () => {
    funnel.abandon('cancel');
    if (claudePending) setCancelledPending(claudePending.expiresAt);
    setAdding(false);
    setMethod(null);
    setCodeStep(false);
    const id = signIn?.signInId ?? resumedPending?.signInId;
    setSignIn(null);
    await cancelClaudeSignIn(workspaceId, id);
  });

  if (agent === 'antigravity' && !enabled) return null;

  return <div className="space-y-2">
    <div className="flex items-center gap-2"><FleetAgentMark agent={agent} className="h-4 w-4 rounded-[3px]" /><span className="text-[13px] font-medium">{agentLabel}</span></div>
    {ordered.map((account, index) => <FleetAccountRow key={account.id} account={account} active={activeId === account.id} switchAtPercent={switchAtPercent} index={index} ids={ids} workspaceId={workspaceId} onChanged={onChanged} naming={namingId === account.id} onNamed={() => setNamingId(null)} claudePending={claudePending} codexPending={codexPending} />)}
    {ordered.length === 0 && <p className="text-xs text-muted-foreground">Not connected</p>}
    {!adding && !claudeAwaiting && !codexNewPending ? <Button size="sm" variant="outline" onClick={() => { setNamingId(null); setAdding(true); }}>{agent === 'antigravity' ? (ordered.length === 0 ? 'Add Google Antigravity account' : 'Add another Google Antigravity account') : ordered.length === 0 ? `Connect ${agentLabel}` : `Add another ${agentLabel} account`}</Button> : (
      <div className="rounded-md border p-2.5 space-y-2">
        {agent === 'antigravity' ? <AntigravityConnect workspaceId={workspaceId} onConnected={done} /> : null}
        {agent === 'claude' && !method && !claudeAwaiting && <div className="flex gap-2">
          <Button size="sm" disabled={busy} onClick={() => startSignIn()}>Sign in</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setMethod('key')}>Paste an API key</Button>
        </div>}
        {agent === 'codex' && method !== 'key' && <div className="space-y-2">
          <CodexDeviceSignInStep
            workspaceId={workspaceId}
            newAccount
            pending={codexNewPending}
            onConnected={(accountId) => done(accountId)}
            onCancel={() => { if (codexLive) setCancelledCodex(codexLive.pollId); setAdding(false); setMethod(null); setError(null); }}
          />
          <button type="button" className="block text-xs text-muted-foreground underline underline-offset-2" disabled={busy} onClick={() => setMethod('key')}>No ChatGPT subscription? Use an OpenAI API key</button>
          <CodexAuthJsonPaste inputLabel="Codex auth JSON" busy={busy} onSave={(json) => run(async () => { trackStarted(agent, 'codex_paste', funnel); const config = await trackFailure(agent, 'parse', funnel, async () => codexConfig(json)); const result = await trackFailure(agent, 'save', funnel, () => api.cloudProviders.saveConfig('selfhosted', workspaceId, config, { codexNewAccount: true })); trackConnected(agent, funnel); await done(result.accountId); })} />
        </div>}
        {method === 'key' && <div className="space-y-2">
          <Input label={`${agentLabel} API key`} aria-label={`${agentLabel} API key`} type="password" value={key} onChange={(e) => setKey(e.target.value)} disabled={busy} />
          <Button size="sm" disabled={busy || !key.trim()} onClick={() => void run(async () => { trackStarted(agent, agent === 'claude' ? 'claude_api_key' : 'codex_api_key', funnel); const added = await trackFailure(agent, 'save', funnel, () => api.cloudProviders.fleetAccounts.add(workspaceId, agent, agent === 'claude' ? 'anthropic_key' : 'openai_key', key.trim())); trackConnected(agent, funnel); await done(added.id); })}>Add account</Button>
        </div>}
        {claudeAwaiting && <ClaudeCodeStep
          workspaceId={workspaceId}
          inputLabel="Code from Anthropic"
          signInUrl={signIn?.url ?? null}
          blocked={signIn?.blocked ?? false}
          busy={busy}
          failed={Boolean(error)}
          onFinish={finishClaude}
          onRestart={() => startSignIn(true)}
          onCancel={cancelClaude}
        />}
        {!claudeAwaiting && (agent !== 'codex' || method === 'key') && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { funnel.abandon('cancel'); setAdding(false); setMethod(null); setCodeStep(false); setError(null); }}>Cancel</Button>}
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </div>
    )}
  </div>;
}
