import { AntigravitySignIn } from './AntigravitySignIn';
import { useFeatures } from '../../../lib/features';
import { cloudProviders, type CloudProviderInfo } from '@talyn/client/native';
import type { FleetAccountsResponse, FleetAgent } from '@talyn/shared';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';

import { useMobileRuntime, useWorkspace } from '../../../auth/AuthProvider';
import { PickerSheet } from '../../../components/PickerSheet';
import { AppText, Button, Disclosure, Divider, Field, Group, Input, Pill, Row, SectionHeader, Spinner } from '../../../components/UI';
import { trackEvent } from '../../../lib/analytics';
import { mono } from '../../../theme/tokens';
import { useResource } from '../../../workflow/hooks';
import { webUrl } from '../../more/Page';
import { useRemote } from '../../more/useRemote';
import { ApiKeyForm } from './ApiKeyForm';
import { accountErrorMessage, errorCode, errorText, AGENT_SHORT, agentState, CODEX_SETTINGS_PATH, CODEX_STEPS, connectTarget, FLEET_AGENTS,
  looksLikeClaudeCode, REAUTH_DETAIL, type ConnectTarget } from './model';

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
  /** Called when the person picks an agent from the list. */
  onChoose?(agent: FleetAgent): void;
  /** Called when a new account is added, before the person names it. */
  onAdded?(): void;
}

const DETAIL: Record<FleetAgent, string> = { claude: 'Use your Claude Pro or Max subscription.', codex: 'Use your ChatGPT subscription.', antigravity: 'Google Antigravity (subscription) or Gemini API key.' };

/** The account list, or null on an older backend that has none. */
export async function loadFleetAccounts(workspaceId: string): Promise<FleetAccountsResponse | null> {
  try { return await cloudProviders.fleetAccounts.list(workspaceId); }
  catch (error) { if ((error as { status?: number }).status === 404) return null; throw error; }
}

/**
 * Connect a Talyn Fleet agent in the app, like web `FleetAgentRow` and
 * `FleetAccountsList`. Claude signs in on Anthropic's page and the user pastes
 * back the code it shows. Codex signs in with `codex login`, which needs a
 * computer, so the panel says how and offers an API key. Embeddable, for
 * onboarding; `ConnectAgentSheet` wraps it for everywhere else.
 */
export function ConnectAgentPanel({ agent, onConnected, accountId, add = false, workspaceId, onChoose, onAdded }: ConnectAgentPanelProps) {
  const features = useFeatures();
  const { workflow } = useMobileRuntime();
  const selected = useWorkspace().selected ?? '';
  const ws = workspaceId ?? selected;
  const [choice, setChoice] = useState<FleetAgent | null>(null);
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

  if (!chosen) {
    return <View style={styles.stack}>
      <AppText variant="meta" tone="muted">Use your Claude or ChatGPT subscription.</AppText>
      <Group>
        {FLEET_AGENTS.filter((item) => item !== 'antigravity' || features?.antigravity === true).map((item, index) => {
          const state = agentState(item, accounts.data, fleet);
          return <Row key={item} title={AGENT_SHORT[item]} subtitle={DETAIL[item]} chevron divider={index < FLEET_AGENTS.length - 1}
            accessibilityLabel={`${AGENT_SHORT[item]}: ${state.label}`} onPress={() => { onChoose?.(item); setChoice(item); }}
            trailing={state.connected ? <Pill label={state.label} tone={state.tone} /> : undefined} />;
        })}
      </Group>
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
      ? <ClaudeSignIn workspaceId={ws} target={target} reconnecting={reconnecting} onConnected={(id) => connected(id ? { id } : undefined)} />
      : <CodexOnComputer connected={state.connected && !state.reauth} onCheck={async () => {
        await accounts.refresh();
        await Promise.allSettled([workflow.load('providers'), workflow.load('readiness')]);
      }} onConnected={onConnected} />}
    {chosen === 'antigravity' ? null : chosen === 'claude'
      ? <Disclosure title="Use an API key instead">
        <ApiKeyForm agent="claude" workspaceId={ws} onAdded={(added) => { void connected(added.id ? { id: added.id, label: added.label } : undefined); }} />
      </Disclosure>
      : <>
        <Divider />
        <SectionHeader title="Or use an API key" />
        <ApiKeyForm agent={chosen} workspaceId={ws} onAdded={(added) => { void connected(added.id ? { id: added.id, label: added.label } : undefined); }} />
      </>}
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

/**
 * Two steps with a browser trip between them. The PKCE verifier stays on the
 * server, so the pasted code is worthless on its own. The server refuses a
 * grant that cannot run a model; its sentence is shown as it is.
 */
function ClaudeSignIn({ workspaceId, target, reconnecting, onConnected }: {
  workspaceId: string; target: ConnectTarget; reconnecting: boolean; onConnected(addedId?: string): Promise<void>;
}) {
  const [step, setStep] = useState<'start' | 'code'>('start');
  const [url, setUrl] = useState<string | null>(null);
  // The account the sign-in was started for. Finishing must name the same one.
  const [started, setStarted] = useState<ConnectTarget>(undefined);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  // The sign-in in flight, until it connects, fails or is abandoned.
  const pending = useRef<number | null>(null);
  const abandon = useCallback((via: 'back' | 'closed') => {
    if (pending.current === null) return;
    const elapsed = Date.now() - pending.current;
    pending.current = null;
    trackEvent('cloud_provider_signin_abandoned', {
      provider: 'selfhosted', agent: 'claude', method: 'claude_oauth', via, elapsed_ms: elapsed,
    });
  }, []);
  useEffect(() => () => { mounted.current = false; abandon('closed'); }, [abandon]);

  const prefill = useCallback(async () => {
    try {
      if (!(await Clipboard.hasStringAsync())) return;
      const text = await Clipboard.getStringAsync();
      if (mounted.current && looksLikeClaudeCode(text)) setCode((current) => current.trim() ? current : text.trim());
    } catch { /* The clipboard is a convenience; the field still takes a paste. */ }
  }, []);

  // Android returns from the browser without resolving the open, so coming back to the app checks too.
  useEffect(() => {
    if (step !== 'code') return undefined;
    let away = false;
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active') { away = true; return; }
      if (away) { away = false; void prefill(); }
    });
    return () => subscription.remove();
  }, [step, prefill]);

  const open = async (address: string) => {
    if (!address.startsWith('https://')) throw new Error('The sign-in page address is not valid.');
    await WebBrowser.openBrowserAsync(address);
    await prefill();
  };

  const start = async () => {
    setBusy(true); setError(null);
    trackEvent('cloud_provider_signin_started', { provider: 'selfhosted', agent: 'claude', method: 'claude_oauth' });
    pending.current = Date.now();
    try {
      const result = await cloudProviders.startClaudeSignIn(workspaceId, target);
      setUrl(result.url); setStarted(target); setStep('code');
      setBusy(false);
      await open(result.url);
    } catch (failure) {
      pending.current = null;
      trackEvent('cloud_provider_connect_failed', { provider: 'selfhosted', agent: 'claude', stage: 'start', error: errorText(failure), error_code: errorCode(failure) });
      if (mounted.current) setError(accountErrorMessage(failure, 'Could not start the Claude sign-in.'));
    } finally { if (mounted.current) setBusy(false); }
  };

  const finish = async () => {
    setBusy(true); setError(null);
    try {
      const result = await cloudProviders.completeClaudeSignIn(workspaceId, code.trim(), started);
      pending.current = null;
      trackEvent('cloud_provider_connected', { provider: 'selfhosted', agent: 'claude' });
      setCode('');
      await onConnected(started && 'newAccount' in started ? result.accountId : undefined);
    } catch (failure) {
      pending.current = null;
      trackEvent('cloud_provider_connect_failed', { provider: 'selfhosted', agent: 'claude', stage: 'finish', error: errorText(failure), error_code: errorCode(failure) });
      if (mounted.current) setError(accountErrorMessage(failure, 'Could not finish the Claude sign-in.'));
    } finally { if (mounted.current) setBusy(false); }
  };

  const paste = async () => {
    try {
      const text = (await Clipboard.getStringAsync()).trim();
      if (text) { setCode(text); setError(null); }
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
    <AppText variant="meta" tone="muted">Approve the request in the browser, then copy the code Anthropic shows you and paste it here.</AppText>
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
    </View>
    <View style={styles.actions}>
      {url ? <Button size="sm" variant="quiet" title="Open the sign-in page again" disabled={busy}
        onPress={() => { void open(url).catch(() => setError('Could not open the sign-in page.')); }} /> : null}
      <Button size="sm" variant="quiet" title="Back" disabled={busy} onPress={() => { abandon('back'); setStep('start'); setCode(''); setError(null); }} />
    </View>
  </View>;
}

/** The ChatGPT sign-in needs `codex login`, so it is finished on a computer. */
function CodexOnComputer({ connected, onCheck, onConnected }: { connected: boolean; onCheck(): Promise<void>; onConnected(): void }) {
  const [copied, setCopied] = useState(false);
  const [checked, setChecked] = useState(false);
  const [checking, setChecking] = useState(false);
  useEffect(() => { if (checked && connected) onConnected(); }, [checked, connected, onConnected]);
  const link = webUrl(CODEX_SETTINGS_PATH);
  return <View style={styles.stack}>
    <SectionHeader title="Finish on your computer" detail="The ChatGPT sign-in uses the Codex command line, so it runs on a computer." />
    <View style={{ gap: 6 }}>
      {CODEX_STEPS.map((text, index) => <View key={text} style={styles.step}>
        <AppText variant="meta" tone="muted" style={styles.stepNumber}>{index + 1}.</AppText>
        <AppText variant="meta" style={{ flex: 1 }}>{text}</AppText>
      </View>)}
    </View>
    <AppText variant="meta" tone="muted">The Talyn desktop app can do this in one click.</AppText>
    {checked && !connected && !checking ? <AppText accessibilityRole="alert" variant="meta" tone="muted">Codex is not connected yet.</AppText> : null}
    <View style={styles.actions}>
      <Button size="sm" variant="secondary" title={copied ? 'Link copied' : 'Copy the link'} accessibilityLabel={`Copy the link ${link}`}
        onPress={() => { void Clipboard.setStringAsync(link).then(() => setCopied(true)).catch(() => undefined); }} />
      <Button size="sm" variant="quiet" title="Check again" loading={checking} disabled={checking}
        onPress={() => { setChecking(true); void onCheck().finally(() => { setChecking(false); setChecked(true); }); }} />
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
  // Refresh when the account is added too, so closing the sheet at the name step still shows it.
  return <PickerSheet visible={visible} title={heading} onClose={onClose} sections={[]}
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
