import type { FleetAccountsResponse, FleetAccountView, WorkbenchReadiness } from '@talyn/shared';

import { defaultOptions, defaultPatch, defaultValue } from '../features/agents/model';
import { accountActions, accountErrorMessage, agentState, apiKeyError, connectTarget, codexCountdown, looksLikeClaudeCode, movedOrder, resumableClaudeSignIn, resumableCodexDeviceSignIn } from '../features/agents/connect/model';
import { CONNECT_ACTION, connectNotice } from '../features/create/model';

const account = (patch: Partial<FleetAccountView> = {}): FleetAccountView => ({
  id: 'a1', agent: 'claude', kind: 'claude_oauth', label: 'Claude 1', priority: 0, needsReauth: false, held: null, usage: null, over: false, ...patch,
});
const response = (accounts: FleetAccountView[]): FleetAccountsResponse => ({ accounts, switchAtPercent: 90, active: { claude: null, codex: null, antigravity: null } });

describe('Claude code detection', () => {
  const state = '0123456789abcdef0123456789abcdef';
  it.each<[string, string | null | undefined, boolean]>([
    ['a code and state', `AbCdEf0123456789_-xyz#${state}`, true],
    ['surrounding whitespace', `  AbCdEf0123456789_-xyz#${state}\n`, true],
    ['no state', 'AbCdEf0123456789_-xyz', false],
    ['a short code', `abc#${state}`, false],
    ['a short state', 'AbCdEf0123456789_-xyz#abc', false],
    ['two hashes', `AbCdEf0123456789#${state}#${state}`, false],
    ['a space inside', `AbCdEf 0123456789xyz#${state}`, false],
    ['a URL', `https://example.com/page#${state}`, false],
    ['the callback address', `https://console.anthropic.com/oauth/code/callback?code=AbCdEf0123456789_-xyz&state=${state}`, true],
    ['the callback address with state first', `https://console.anthropic.com/oauth/code/callback?state=${state}&code=AbCdEf0123456789_-xyz`, true],
    ['an address with a short code', 'https://example.com/cb?code=abc', false],
    ['an http address', 'http://example.com/cb?code=AbCdEf0123456789_-xyz', false],
    ['an address with a code fragment only', `https://example.com/cb#code=AbCdEf0123456789_-xyz`, false],
    ['a sentence', 'Remember to buy milk tomorrow', false],
    ['empty', '', false],
    ['null', null, false],
    ['undefined', undefined, false],
  ])('%s', (_name, text, expected) => expect(looksLikeClaudeCode(text)).toBe(expected));
});

describe('resumableClaudeSignIn', () => {
  const live = '2099-01-01T00:00:00.000Z';
  it.each<[string, Parameters<typeof resumableClaudeSignIn>[0], Parameters<typeof resumableClaudeSignIn>[1], boolean]>([
    ['nothing pending', null, { newAccount: true }, false],
    ['a new account for a new account', { expiresAt: live, newAccount: true }, { newAccount: true }, true],
    ['an older single sign-in for a new account', { expiresAt: live }, { newAccount: true }, true],
    ['a reconnect for the same account', { expiresAt: live, accountId: 'a1' }, { accountId: 'a1' }, true],
    ['a reconnect for another account', { expiresAt: live, accountId: 'a2' }, { accountId: 'a1' }, false],
    ['a reconnect for a new account', { expiresAt: live, accountId: 'a1' }, { newAccount: true }, false],
    ['a new account for a reconnect', { expiresAt: live, newAccount: true }, { accountId: 'a1' }, false],
    ['an expired sign-in', { expiresAt: '2000-01-01T00:00:00.000Z', newAccount: true }, { newAccount: true }, false],
  ])('%s', (_name, pending, target, expected) => expect(resumableClaudeSignIn(pending, target) !== null).toBe(expected));
});

describe('API key validation', () => {
  it.each<[string, 'claude' | 'codex', string, string | null]>([
    ['an empty Claude key', 'claude', '   ', 'Paste a key.'],
    ['a Console key', 'claude', 'sk-ant-api03-abc', null],
    ['a setup token', 'claude', 'sk-ant-oat01-abc', null],
    ['a padded Console key', 'claude', '  sk-ant-api03-abc  ', null],
    ['an OpenAI key for Claude', 'claude', 'sk-proj-abc', 'That does not look like a Claude credential. Expected an OAuth token (sk-ant-oat…) from a Claude subscription, or a Console API key (sk-ant-api…).'],
    ['a key with a space for Claude', 'claude', 'sk-ant-api03 abc', 'That does not look like a Claude credential. Expected an OAuth token (sk-ant-oat…) from a Claude subscription, or a Console API key (sk-ant-api…).'],
    ['an empty OpenAI key', 'codex', '', 'Paste a key.'],
    ['an OpenAI key', 'codex', 'sk-proj-abc', null],
    ['a plain word for Codex', 'codex', 'password', 'That does not look like an OpenAI platform key. Expected sk-….'],
    ['a bare prefix for Codex', 'codex', 'sk-', 'That does not look like an OpenAI platform key. Expected sk-….'],
  ])('%s', (_name, agent, key, expected) => expect(apiKeyError(agent, key)).toBe(expected));
});

describe('connect target', () => {
  const stale = account({ id: 'stale', needsReauth: true });
  const staleKey = account({ id: 'key', kind: 'anthropic_key', needsReauth: true, label: 'Key' });
  const codex = account({ id: 'cx', agent: 'codex', kind: 'codex_oauth', needsReauth: true, label: 'Codex 1' });
  it.each<[string, FleetAccountsResponse | null | undefined, 'claude' | 'codex', { accountId?: string; add?: boolean }, unknown]>([
    ['an older backend', null, 'claude', {}, undefined],
    ['a list still loading', undefined, 'claude', {}, undefined],
    ['an older backend with a named account', null, 'claude', { accountId: 'x' }, { accountId: 'x' }],
    ['no accounts', response([]), 'claude', {}, { newAccount: true }],
    ['a healthy account', response([account()]), 'claude', {}, { newAccount: true }],
    ['a subscription to reconnect', response([account(), stale]), 'claude', {}, { accountId: 'stale' }],
    ['a reconnect skipped by add', response([stale]), 'claude', { add: true }, { newAccount: true }],
    ['a named account', response([stale]), 'claude', { accountId: 'a1' }, { accountId: 'a1' }],
    ['a stale API key, not a sign-in', response([staleKey]), 'claude', {}, { newAccount: true }],
    ['another agent’s stale account', response([codex]), 'claude', {}, { newAccount: true }],
    ['a stale Codex sign-in', response([codex]), 'codex', {}, { accountId: 'cx' }],
  ])('%s', (_name, value, agent, options, expected) => expect(connectTarget(value, agent, options)).toEqual(expected));
});

describe('agent state', () => {
  it.each<[string, FleetAccountsResponse | null | undefined, { connectedAgents?: string[]; reauthAgents?: string[] } | undefined, string, boolean, boolean]>([
    ['no accounts', response([]), undefined, 'Not connected', false, false],
    ['one healthy account', response([account()]), undefined, 'Connected', true, false],
    ['a healthy and a stale account', response([account(), account({ id: 'b', needsReauth: true })]), undefined, 'Connected', true, false],
    ['only stale accounts', response([account({ needsReauth: true })]), undefined, 'Reconnect needed', true, true],
    ['an older backend, connected', null, { connectedAgents: ['claude'] }, 'Connected', true, false],
    ['an older backend, reconnect', null, { connectedAgents: ['claude'], reauthAgents: ['claude'] }, 'Reconnect needed', true, true],
    ['an older backend, nothing', null, { connectedAgents: ['codex'] }, 'Not connected', false, false],
    ['nothing known', undefined, undefined, 'Not connected', false, false],
  ])('%s', (_name, value, fleet, label, connected, reauth) => {
    expect(agentState('claude', value, fleet)).toMatchObject({ label, connected, reauth });
  });
});

describe('account actions', () => {
  it.each<[string, Partial<FleetAccountView>, number, number, string[]]>([
    ['a lone subscription', {}, 0, 1, ['refresh', 'rename', 'remove']],
    ['a stale subscription', { needsReauth: true }, 0, 1, ['reconnect', 'refresh', 'rename', 'remove']],
    ['a stale ChatGPT sign-in', { kind: 'codex_oauth', needsReauth: true }, 0, 1, ['reconnect', 'refresh', 'rename', 'remove']],
    ['a stale API key', { kind: 'anthropic_key', needsReauth: true }, 0, 1, ['rename', 'remove']],
    ['the first of three', {}, 0, 3, ['refresh', 'down', 'rename', 'remove']],
    ['the middle of three', { kind: 'openai_key' }, 1, 3, ['up', 'down', 'rename', 'remove']],
    ['the last of three', {}, 2, 3, ['refresh', 'up', 'rename', 'remove']],
  ])('%s', (_name, patch, index, count, expected) => expect(accountActions(account(patch), index, count)).toEqual(expected));

  it.each<[number, -1 | 1, string[]]>([
    [0, 1, ['b', 'a', 'c']], [2, -1, ['a', 'c', 'b']], [0, -1, ['a', 'b', 'c']], [2, 1, ['a', 'b', 'c']], [5, 1, ['a', 'b', 'c']],
  ])('moves %i by %i', (index, direction, expected) => expect(movedOrder(['a', 'b', 'c'], index, direction)).toEqual(expected));

  it.each<[string, unknown, string]>([
    ['a turned-off second account', { code: 'multi_account_disabled', message: 'Multiple accounts are disabled' }, 'Adding more accounts is turned off for this workspace.'],
    ['a refused grant', { message: 'This sign-in cannot run a model.' }, 'This sign-in cannot run a model.'],
    ['a blank message', { message: '  ' }, 'Fallback.'],
    ['nothing', null, 'Fallback.'],
  ])('error for %s', (_name, error, expected) => expect(accountErrorMessage(error, 'Fallback.')).toBe(expected));
});

describe('default agent', () => {
  const providers = [
    { type: 'selfhosted', displayName: 'Talyn Fleet', connected: true, connectedAgents: ['claude', 'codex', 'gemini'] },
    { type: 'posthog_code', displayName: 'PostHog Code', connected: true },
    { type: 'other', displayName: 'Other', connected: false },
  ];
  it('offers automatic, each connected agent and ask', () => {
    expect(defaultOptions(providers).map((option) => option.value)).toEqual(['', 'selfhosted:claude', 'selfhosted:codex', 'posthog_code', 'ask']);
    expect(defaultOptions(providers)[1].label).toBe('Talyn Fleet · Claude');
  });
  it.each<[string, Record<string, unknown> | null, string]>([
    ['nothing stored', null, ''],
    ['ask', { defaultCloudProvider: 'ask' }, 'ask'],
    ['PostHog Code', { defaultCloudProvider: 'posthog_code' }, 'posthog_code'],
    ['the fleet on a Claude model', { defaultCloudProvider: 'selfhosted', fleetModel: 'claude-opus-5-5' }, 'selfhosted:claude'],
    ['the fleet on a Codex model', { defaultCloudProvider: 'selfhosted', fleetModel: 'gpt-6-astra' }, 'selfhosted:codex'],
  ])('reads %s', (_name, settings, expected) => expect(defaultValue(settings as never)).toBe(expected));

  it.each<[string, string, Record<string, unknown>, Record<string, unknown>]>([
    ['automatic clears the default', '', { fleetModel: 'claude-opus-5-5' }, { defaultCloudProvider: null }],
    ['ask', 'ask', {}, { defaultCloudProvider: 'ask' }],
    ['the same vendor keeps the model', 'selfhosted:claude', { fleetModel: 'claude-opus-5-5' }, { defaultCloudProvider: 'selfhosted' }],
  ])('patch for %s', (_name, value, settings, expected) => expect(defaultPatch(value, settings as never)).toEqual(expected));

  it('remembers the model it leaves when the vendor changes', () => {
    const patch = defaultPatch('selfhosted:codex', { fleetModel: 'claude-opus-5-5' } as never);
    expect(patch.defaultCloudProvider).toBe('selfhosted');
    expect(patch.fleetModels).toEqual({ claude: 'claude-opus-5-5' });
    expect(String(patch.fleetModel)).toMatch(/^gpt-/);
  });
});

describe('composer connect notice', () => {
  const sandbox = (claude: unknown, ok = true): WorkbenchReadiness['sandbox'] => ({ ok, reasons: ok ? [] : [{ code: 'fleet_not_deployed', message: 'Down' }],
    agents: { claude, codex: { ok: true } } } as WorkbenchReadiness['sandbox']);
  it.each<[string, WorkbenchReadiness['sandbox'] | null, unknown]>([
    ['loading', null, null],
    ['a ready agent', sandbox({ ok: true }), null],
    ['a sandbox outage', sandbox({ ok: true }, false), null],
    ['another reason', sandbox({ ok: false, reason: { code: 'fleet_capacity', message: 'Busy' } }), null],
    ['no subscription', sandbox({ ok: false, reason: { code: 'agent_not_connected', message: 'x' } }),
      { agent: 'claude', kind: 'connect', message: 'Claude is not connected. Connect your Claude subscription to start.', action: 'Connect' }],
    ['an expired sign-in', sandbox({ ok: false, reason: { code: 'agent_reauth_required', message: 'x' } }),
      { agent: 'claude', kind: 'reauth', message: 'The Claude sign-in has expired. Sign in again to start.', action: 'Sign in' }],
  ])('%s', (_name, value, expected) => expect(connectNotice(value, 'claude')).toEqual(expected));

  it('names ChatGPT for Codex', () => {
    const value = { ok: true, reasons: [], agents: { claude: { ok: true }, codex: { ok: false, reason: { code: 'agent_not_connected', message: 'x' } } } } as WorkbenchReadiness['sandbox'];
    expect(connectNotice(value, 'codex')?.message).toBe('Codex is not connected. Connect your ChatGPT subscription to start.');
  });

  it.each([['connect', 'Connect'], ['reauth', 'Sign in again']] as const)('model sheet action for %s', (kind, label) => expect(CONNECT_ACTION[kind]).toBe(label));
});

it('keeps the saved provider model when the legacy model differs', () => {
  expect(defaultPatch('selfhosted:codex', { fleetModel: 'claude-sonnet-5',
    fleetModels: { claude: 'claude-opus-5-5', codex: 'gpt-6-astra' } } as never)).toEqual({
    defaultCloudProvider: 'selfhosted', fleetModel: 'gpt-6-astra',
    fleetModels: { claude: 'claude-opus-5-5', codex: 'gpt-6-astra' },
  });
});

describe('resumableCodexDeviceSignIn', () => {
  const later = new Date(Date.now() + 60_000).toISOString();
  const device = { pollId: 'p', userCode: 'ABCD-EFGH', verificationUrl: 'https://auth.openai.com/codex/device', intervalSec: 5, expiresAt: later };
  it.each<[string, Parameters<typeof resumableCodexDeviceSignIn>[0], Parameters<typeof resumableCodexDeviceSignIn>[1], boolean]>([
    ['a new-account sign-in for a new account', { ...device, newAccount: true }, { newAccount: true }, true],
    ['a primary sign-in on an older target', device, undefined, true],
    ['a reconnect for this account', { ...device, accountId: 'a' }, { accountId: 'a' }, true],
    ['a reconnect for another account', { ...device, accountId: 'b' }, { accountId: 'a' }, false],
    ['a reconnect seen by an add', { ...device, accountId: 'a' }, { newAccount: true }, false],
    ['an expired sign-in', { ...device, expiresAt: new Date(0).toISOString() }, { newAccount: true }, false],
    ['nothing', null, { newAccount: true }, false],
  ])('%s', (_name, pending, target, resumes) => {
    expect(resumableCodexDeviceSignIn(pending, target) !== null).toBe(resumes);
  });
});

describe('codexCountdown', () => {
  it.each([
    [15 * 60_000, 'Code expires in 15:00'],
    [61_000, 'Code expires in 1:01'],
    [9_000, 'Code expires in 0:09'],
    [0, 'The code expired.'],
    [-5_000, 'The code expired.'],
  ])('reads %i ms left', (left, text) => {
    expect(codexCountdown(new Date(1_000_000 + left).toISOString(), 1_000_000)).toBe(text);
  });
});
