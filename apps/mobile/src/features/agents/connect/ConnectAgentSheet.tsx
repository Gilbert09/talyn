import { AntigravitySignIn } from './AntigravitySignIn';
import { useFeatures } from '../../../lib/features';
import { cloudProviders, type CloudProviderInfo } from '@talyn/client/native';
import type { ClaudePendingSignIn, FleetAccountsResponse, FleetAccountView, FleetAgent } from '@talyn/shared';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';

import { useMobileRuntime, useWorkspace } from '../../../auth/AuthProvider';
import { PickerSheet } from '../../../components/PickerSheet';
import { AppText, Button, Disclosure, Field, Group, Input, Pill, Row, Spinner } from '../../../components/UI';
import { trackEvent } from '../../../lib/analytics';
import { mono } from '../../../theme/tokens';
import { useResource } from '../../../workflow/hooks';
import { useRemote } from '../../more/useRemote';
import { ApiKeyForm } from './ApiKeyForm';
import { CodexDeviceSignIn } from './CodexDeviceSignIn';
import { accountErrorMessage, errorCode, errorText, AGENT_SHORT, agentState, CLAUDE_STEPS, connectTarget, FLEET_AGENTS,
  looksLikeClaudeCode, REAUTH_DETAIL, resumableClaudeSignIn, type ConnectTarget } from './model';

export interface ConnectAgentPanelProps {
  /** The agent to connect. Without one the panel first asks which. */
  agent?: FleetAgent;
  /** Called once the agent is connected and the cached state is refreshed. */
  onConnected(): void;
  /** Reconnect this account rather than choosing one. */
  accountId?: string;
  /** Add a new account even when an existing one needs a reconnect. */
  add?: boolean;
  /** The workspace to connect. Defaults to the selected one. */
  workspaceId?: string;
  /** Called when the person picks an agent from the list, or the API key path. */
  onChoose?(agent: FleetAgent | 'api_key'): void;
  /** Called when a new account is added, before the person names it. */
  onAdded?(): void;
  /** The line above the agent list. */
  intro?: string;
}

const DETAIL: Record<FleetAgent, string> = { claude: 'Use your Claude Pro or Max subscription.', codex: 'Sign in with your ChatGPT subscription.', antigravity: 'Google Antigravity (subscription) or Gemini API key.' };

/** The account list, or null on an older backend that has none. */
export async function loadFleetAccounts(workspaceId: string): Promise<FleetAccountsResponse | null> {
  try { return await cloudProviders.fleetAccounts.list(workspaceId); }
  catch (error) { if ((error as { status?: number }).status === 404) return null; throw error; }
}

/**
 * Connect a Talyn Fleet agent in the app, like web `FleetAgentRow` and
 * `FleetAccountsList`. Claude signs in on Anthropic's page and the user pastes
 * back the code it shows. Codex signs in with a device code the user enters
 * on OpenAI's page. Both offer an API key second. Embeddable, for onboarding;
 * `ConnectAgentSheet` wraps it for everywhere else.
 */
export function ConnectAgentPanel({ agent, onConnected, accountId, add = false, workspaceId, onChoose, onAdded,
  intro = 'Talyn runs the agent on your own Claude or ChatGPT subscription.' }: ConnectAgentPanelProps) {
  const features = useFeatures();
  const { workflow } = useMobileRuntime();
  const selected = useWorkspace().selected ?? '';
  const ws = workspaceId ?? selected;
  const [choice, setChoice] = useState<FleetAgent | null>(null);
  const [keysOnly, setKeysOnly] = useState(false);
  const [antigravityMethod, setAntigravityMethod] = useState<'sign_in' | 'key' | null>(accountId ? 'sign_in' : null);
  const chosen = agent ?? choice;
  const accounts = useRemote<FleetAccountsResponse | null>(ws ? `fleet-accounts:${ws}` : null, () => loadFleetAccounts(ws));
  const providers = useResource<CloudProviderInfo[]>('providers');
  const fleet = ws === selected ? providers.data?.find((provider) => provider.type === 'selfhosted') : undefined;
  // A new account the server just named. The panel asks for a better name before it finishes.
  const [naming, setNaming] = useState<{ id: string; label?: string } | null>(null);

  const connected = useCallback(async (added?: { id: string; label?: string }) => {
    await accounts.refresh();
    // The composer and the agent lists read these, so they change without a restart.
    await Promise.allSettled([workflow.load('providers'), workflow.load('readiness'), workflow.load('workspace')]);
    if (added) { setNaming(added); onAdded?.(); }
    else onConnected();
  }, [accounts, workflow, onConnected, onAdded]);

  if (naming) {
    const label = accounts.data?.accounts.find((account) => account.id === naming.id)?.label ?? naming.label ?? AGENT_SHORT[chosen ?? 'claude'];
    return <NameAccount accountId={naming.id} initial={label} onDone={onConnected} />;
  }

  const keyAdded = (added: FleetAccountView) => { void connected(added.id ? { id: added.id, label: added.label } : undefined); };
  if (!chosen && keysOnly) {
    return <View style={styles.stack}>
      <View style={{ alignSelf: 'flex-start' }}>
        <Button variant="quiet" size="sm" icon={{ ios: 'chevron.left', android: 'chevron_left' }} title="Choose a different agent"
          onPress={() => setKeysOnly(false)} />
      </View>
      <AppText variant="meta" tone="muted">Use an Anthropic or OpenAI API key. Usage is billed by Anthropic or OpenAI.</AppText>
      <ApiKeyForm agent="claude" workspaceId={ws} onAdded={keyAdded} />
      <ApiKeyForm agent="codex" workspaceId={ws} onAdded={keyAdded} />
    </View>;
  }

  if (!chosen) {
    return <View style={styles.stack}>
      <AppText variant="meta" tone="muted">{intro}</AppText>
      <Group>
        {FLEET_AGENTS.filter((item) => item !== 'antigravity' || features?.antigravity === true).map((item, index) => {
          const state = agentState(item, accounts.data, fleet);
          return <Row key={item} title={AGENT_SHORT[item]} subtitle={DETAIL[item]} chevron divider={index < FLEET_AGENTS.length - 1}
            accessibilityLabel={`${AGENT_SHORT[item]}: ${state.label}`} onPress={() => { onChoose?.(item); setChoice(item); }}
            trailing={state.connected ? <Pill label={state.label} tone={state.tone} /> : undefined} />;
        })}
      </Group>
      <View style={{ alignSelf: 'flex-start' }}>
        <Button variant="quiet" size="sm" title="No subscription? Use an API key" onPress={() => { onChoose?.('api_key'); setKeysOnly(true); }} />
      </View>
    </View>;
  }

  // The target decides which account the sign-in writes, so it waits for the list.
  if (accounts.data === undefined && accounts.status === 'loading') {
    return <View style={styles.loading}><Spinner /><AppText variant="meta" tone="muted">Loading accounts</AppText></View>;
  }
  if (chosen === 'antigravity' && features?.antigravity !== true) return null;
  const target = connectTarget(accounts.data, chosen, { accountId, add });
  const state = agentState(chosen, accounts.data, fleet);
  const reconnecting = Boolean(target && 'accountId' in target
    && accounts.data?.accounts.find((account) => account.id === target.accountId)?.needsReauth) || (!add && !accounts.data && state.reauth);
  return <View style={styles.stack}>
    {!agent ? <View style={{ alignSelf: 'flex-start' }}>
      <Button variant="quiet" size="sm" icon={{ ios: 'chevron.left', android: 'chevron_left' }} title="Choose a different agent"
        onPress={() => setChoice(null)} />
    </View> : null}
    {reconnecting ? <AppText variant="meta" tone="muted">{REAUTH_DETAIL[chosen]}</AppText> : null}
    {chosen === 'antigravity' ? <View style={styles.stack}>
      {!antigravityMethod ? <View style={styles.actions}>
        <Button size="sm" title="Sign in with Google (subscription)" onPress={() => setAntigravityMethod('sign_in')} />
        <Button size="sm" variant="secondary" title="Use a Gemini API key" onPress={() => setAntigravityMethod('key')} />
      </View> : null}
      {antigravityMethod === 'sign_in' ? <AntigravitySignIn workspaceId={ws}
        accountId={target && 'accountId' in target ? target.accountId : undefined}
        autoStart={!(target && 'accountId' in target)}
        onConnected={(id) => { void connected(target && 'accountId' in target ? undefined : { id }); }} /> : null}
      {antigravityMethod === 'key' ? <ApiKeyForm agent="antigravity" workspaceId={ws}
        onAdded={(added) => { void connected(added.id ? { id: added.id, label: added.label } : undefined); }} /> : null}
      {antigravityMethod && !accountId ? <Button size="sm" variant="quiet" title="Back" onPress={() => setAntigravityMethod(null)} /> : null}
    </View> : chosen === 'claude'
      ? <ClaudeSignIn key={ws} workspaceId={ws} target={target} reconnecting={reconnecting} pending={accounts.data?.claudePending ?? null}
        onConnected={(id) => connected(id ? { id } : undefined)} />
      : <CodexDeviceSignIn key={ws} workspaceId={ws} target={target} reconnecting={reconnecting} pending={accounts.data?.codexDevicePending ?? null}
        onConnected={(id) => connected(id ? { id } : undefined)} />}
    {chosen === 'antigravity' ? null : chosen === 'claude'
      ? <Disclosure title="Use an API key instead">
        <ApiKeyForm agent="claude" workspaceId={ws} onAdded={(added) => { void connected(added.id ? { id: added.id, label: added.label } : undefined); }} />
      </Disclosure>
      : <Disclosure title="No ChatGPT subscription? Use an OpenAI API key">
        <ApiKeyForm agent="codex" workspaceId={ws} onAdded={(added) => { void connected(added.id ? { id: added.id, label: added.label } : undefined); }} />
      </Disclosure>}
  </View>;
}

/** Name an account right after it connects. Skip keeps the name the server gave it. */
function NameAccount({ accountId, initial, onDone }: { accountId: string; initial: string; onDone(): void }) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const label = value.trim();
    if (!label) { setError('Enter an account name.'); return; }
    if (label === initial) { onDone(); return; }
    setBusy(true); setError(null);
    try {
      await cloudProviders.fleetAccounts.rename(accountId, label);
      onDone();
    } catch (failure) {
      setError(accountErrorMessage(failure, 'Could not rename the account.'));
      setBusy(false);
    }
  };
  return <View style={styles.stack}>
    <AppText variant="meta" tone="muted">Connected. Give this account a name, or keep this one.</AppText>
    <Field label="Account name">
      <Input accessibilityLabel="Account name" value={value} onChangeText={(next) => { setValue(next); setError(null); }}
        autoFocus selectTextOnFocus editable={!busy} returnKeyType="done" onSubmitEditing={() => { void save(); }} />
    </Field>
    {error ? <AppText accessibilityRole="alert" variant="meta" tone="destructive">{error}</AppText> : null}
    <View style={styles.actions}>
      <Button size="sm" title="Save" loading={busy} disabled={busy || !value.trim()} onPress={() => { void save(); }} />
      <Button size="sm" variant="quiet" title="Skip" disabled={busy} onPress={onDone} />
    </View>
  </View>;
}

/** Set when the sheet closes, so a sign-in it unmounts reports `modal_closed`. */
let sheetClosedAt = 0;

type AbandonVia = 'back' | 'modal_closed' | 'unmounted';

interface Attempt { startedAt: number; resumed: boolean; tabOpened: boolean | null; hiddenMs: number; hiddenSince: number | null; wasHidden: boolean }

/**
 * Two steps with a browser trip between them. The PKCE verifier stays on the
 * server, so the pasted code is worthless on its own. The server refuses a
 * grant that cannot run a model; its sentence is shown as it is. The server
 * also keeps the sign-in for 30 minutes, so the code step comes back when the
 * sheet opens again.
 */
function ClaudeSignIn({ workspaceId, target, reconnecting, pending, onConnected }: {
  workspaceId: string; target: ConnectTarget; reconnecting: boolean; pending: ClaudePendingSignIn | null;
  onConnected(addedId?: string): Promise<void>;
}) {
  const [resumed] = useState(() => resumableClaudeSignIn(pending, target));
  const [step, setStep] = useState<'start' | 'code'>(resumed ? 'code' : 'start');
  const [url, setUrl] = useState<string | null>(null);
  // The account the sign-in was started for. Finishing must name the same one.
  const [started, setStarted] = useState<ConnectTarget>(resumed ? target : undefined);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  // The sign-in in flight, until it connects, fails or is abandoned.
  const attempt = useRef<Attempt | null>(null);
  const begin = useCallback((isResumed: boolean) => {
    attempt.current = { startedAt: Date.now(), resumed: isResumed, tabOpened: null, hiddenMs: 0, hiddenSince: null, wasHidden: false };
  }, []);
  const abandon = useCallback((via: AbandonVia) => {
    const current = attempt.current;
    if (!current) return;
    attempt.current = null;
    const now = Date.now();
    trackEvent('cloud_provider_signin_abandoned', {
      provider: 'selfhosted', agent: 'claude', method: 'claude_oauth', via, elapsed_ms: now - current.startedAt,
      was_hidden: current.wasHidden,
      hidden_ms: current.hiddenMs + (current.hiddenSince !== null ? now - current.hiddenSince : 0),
      tab_opened: current.tabOpened, resumed: current.resumed,
    });
  }, []);
  useEffect(() => {
    if (resumed) begin(true);
    return () => { mounted.current = false; abandon(Date.now() - sheetClosedAt < 1000 ? 'modal_closed' : 'unmounted'); };
  }, [resumed, begin, abandon]);

  const prefill = useCallback(async () => {
    try {
      if (!(await Clipboard.hasStringAsync())) return;
      const text = await Clipboard.getStringAsync();
      if (mounted.current && looksLikeClaudeCode(text)) setCode((current) => current.trim() ? current : text.trim());
    } catch { /* The clipboard is a convenience; the field still takes a paste. */ }
  }, []);

  // Time in the background counts as time in the browser. Android returns from
  // the browser without resolving the open, so coming back to the app checks
  // the clipboard too.
  useEffect(() => {
    if (step !== 'code') return undefined;
    let away = false;
    const subscription = AppState.addEventListener('change', (next) => {
      const current = attempt.current;
      if (next !== 'active') {
        away = true;
        if (current) { current.wasHidden = true; current.hiddenSince ??= Date.now(); }
        return;
      }
      if (current && current.hiddenSince !== null) { current.hiddenMs += Date.now() - current.hiddenSince; current.hiddenSince = null; }
      if (away) { away = false; void prefill(); }
    });
    return () => subscription.remove();
  }, [step, prefill]);

  const open = async (address: string) => {
    if (!address.startsWith('https://')) throw new Error('The sign-in page address is not valid.');
    try {
      await WebBrowser.openBrowserAsync(address);
    } catch (failure) {
      if (attempt.current) attempt.current.tabOpened = false;
      throw failure;
    }
    if (attempt.current) attempt.current.tabOpened = true;
    await prefill();
  };

  const start = async (restart = false) => {
    setBusy(true); setError(null);
    trackEvent('cloud_provider_signin_started', { provider: 'selfhosted', agent: 'claude', method: 'claude_oauth' });
    begin(false);
    let address: string;
    try {
      address = (await cloudProviders.startClaudeSignIn(workspaceId, restart ? { ...target, restart: true } : target)).url;
    } catch (failure) {
      attempt.current = null;
      trackEvent('cloud_provider_connect_failed', { provider: 'selfhosted', agent: 'claude', stage: 'start', error: errorText(failure), error_code: errorCode(failure) });
      if (mounted.current) { setError(accountErrorMessage(failure, 'Could not start the Claude sign-in.')); setBusy(false); }
      return;
    }
    if (!mounted.current) return;
    setUrl(address); setStarted(target); setStep('code');
    setBusy(false);
    // The sign-in has started even when the browser does not open, so the
    // step stays and offers to open the page again.
    try { await open(address); }
    catch { if (mounted.current) setError('Could not open the sign-in page. Tap Open the sign-in page again.'); }
  };

  // No URL in this view yet (the sheet was closed, or the app restarted): ask
  // the server for the live one. It mints nothing, so an open tab still works.
  const reopen = async () => {
    setError(null);
    try {
      const address = url ?? (await cloudProviders.claudeSignInPending(workspaceId)).url;
      if (mounted.current) setUrl(address);
      await open(address);
    } catch (failure) {
      if (!mounted.current) return;
      setError(errorCode(failure) === 'signin_not_found' ? 'This sign-in has ended. Tap Start over.' : 'Could not open the sign-in page.');
    }
  };

  const finish = async () => {
    setBusy(true); setError(null);
    try {
      const result = await cloudProviders.completeClaudeSignIn(workspaceId, code.trim(), started);
      attempt.current = null;
      trackEvent('cloud_provider_connected', { provider: 'selfhosted', agent: 'claude' });
      setCode('');
      await onConnected(started && 'newAccount' in started ? result.accountId : undefined);
    } catch (failure) {
      attempt.current = null;
      trackEvent('cloud_provider_connect_failed', { provider: 'selfhosted', agent: 'claude', stage: 'finish', error: errorText(failure), error_code: errorCode(failure) });
      if (mounted.current) setError(accountErrorMessage(failure, 'Could not finish the Claude sign-in.'));
    } finally { if (mounted.current) setBusy(false); }
  };

  const paste = async () => {
    try {
      const text = (await Clipboard.getStringAsync()).trim();
      if (text) { setCode(text); setError(null); }
      else setError('The clipboard is empty. Copy the code from the Claude page first.');
    } catch { setError('Could not read the clipboard. Paste the code into the field.'); }
  };

  if (step === 'start') return <View style={styles.stack}>
    <AppText variant="meta" tone="muted">
      Sign in with your Claude account. Talyn opens Anthropic’s own sign-in page and never sees your password.
    </AppText>
    {error ? <AppText accessibilityRole="alert" variant="meta" tone="destructive">{error}</AppText> : null}
    <Button title={reconnecting ? 'Sign in to Claude again' : 'Sign in with Claude'} loading={busy} disabled={busy || !workspaceId}
      onPress={() => { void start(); }} />
  </View>;

  return <View style={styles.stack}>
    <View style={{ gap: 6 }}>
      {CLAUDE_STEPS.map((text, index) => <View key={text} style={styles.step}>
        <AppText variant="meta" tone="muted" style={styles.stepNumber}>{index + 1}.</AppText>
        <AppText variant="meta" style={{ flex: 1 }}>{text}</AppText>
      </View>)}
    </View>
    <Field label="Code from Anthropic">
      <Input accessibilityLabel="Code from Anthropic" value={code} onChangeText={(value) => { setCode(value); setError(null); }}
        placeholder="Paste the code" autoCapitalize="none" autoCorrect={false} spellCheck={false} autoComplete="off"
        importantForAutofill="no" editable={!busy} returnKeyType="done" onSubmitEditing={() => { if (code.trim()) void finish(); }}
        style={styles.code} />
    </Field>
    {error ? <AppText accessibilityRole="alert" variant="meta" tone="destructive">{error}</AppText> : null}
    <View style={styles.actions}>
      <Button size="sm" title="Finish sign-in" loading={busy} disabled={busy || !code.trim()} onPress={() => { void finish(); }} />
      {!code.trim() ? <Button size="sm" variant="secondary" title="Paste" disabled={busy} onPress={() => { void paste(); }} /> : null}
      {error ? <Button size="sm" variant="secondary" title="Start over" disabled={busy} onPress={() => { void start(true); }} /> : null}
    </View>
    <View style={styles.actions}>
      <Button size="sm" variant="quiet" title="Open the sign-in page again" disabled={busy} onPress={() => { void reopen(); }} />
      <Button size="sm" variant="quiet" title="Back" disabled={busy} onPress={() => { abandon('back'); setStep('start'); setCode(''); setError(null); }} />
    </View>
  </View>;
}

/**
 * The panel in a bottom sheet, for the Agents page and the composer. It
 * closes itself once the agent is connected.
 */
export function ConnectAgentSheet({ visible, onClose, onConnected, title, ...panel }: Omit<ConnectAgentPanelProps, 'onConnected'> & {
  visible: boolean; onClose(): void; onConnected?(): void; title?: string;
}) {
  const heading = title ?? (panel.agent ? `${panel.accountId ? 'Reconnect' : 'Connect'} ${AGENT_SHORT[panel.agent]}` : 'Connect an agent');
  const done = useCallback(() => { onConnected?.(); onClose(); }, [onConnected, onClose]);
  const close = useCallback(() => { sheetClosedAt = Date.now(); onClose(); }, [onClose]);
  // Refresh when the account is added too, so closing the sheet at the name step still shows it.
  return <PickerSheet visible={visible} title={heading} onClose={close} sections={[]}
    empty={visible ? <View style={styles.sheetBody}><ConnectAgentPanel {...panel} onConnected={done} onAdded={onConnected} /></View> : null} />;
}

const styles = StyleSheet.create({
  stack: { gap: 12 },
  loading: { alignItems: 'center', gap: 8, paddingVertical: 24 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  code: { ...mono(400), fontSize: 14 },
  step: { flexDirection: 'row', gap: 6 },
  stepNumber: { minWidth: 16 },
  sheetBody: { paddingHorizontal: 16, paddingTop: 4, paddingBottom: 16 },
});
