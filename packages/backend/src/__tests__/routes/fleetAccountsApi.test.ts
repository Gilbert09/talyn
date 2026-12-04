import { randomBytes } from 'node:crypto';
import type { Request, Response, Router } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANTIGRAVITY_STATE_PATHS, type FleetAccountsResponse } from '@talyn/shared';
import { createTestDb, seedUser, TEST_USER_ID } from '../helpers/testDb.js';
import type { Database } from '../../db/client.js';
import { workspaces } from '../../db/schema.js';
import { cloudProviderReadRoutes, cloudProviderRoutes } from '../../routes/cloudProviders.js';
import { addFleetAccount, getFleetAccountWithCredential, listFleetAccounts, setFleetAccountUsage, updateFleetAccountCredential } from '../../services/selfHosted/accounts.js';
import { patchSelfHostedConfig, readSelfHostedConfig } from '../../services/selfHosted/credentials.js';
import { ANTIGRAVITY_USAGE_COMMAND } from '../../services/selfHosted/antigravityUsage.js';
import { FleetClient, type FleetExecOutcome } from '../../services/selfHosted/client.js';
import { registerCloudProvider } from '../../services/cloudProviders/registry.js';
import { selfHostedProvider } from '../../services/cloudProviders/selfhosted/provider.js';
import { decryptString, encryptString } from '../../services/tokenCrypto.js';

const WS = 'fleet-api-mine';
const OTHER = 'fleet-api-other';

describe('fleet accounts API', () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let routers: Router[];

  beforeEach(async () => {
    ({ db, cleanup } = await createTestDb());
    await seedUser(db, { id: TEST_USER_ID });
    await seedUser(db, { id: 'fleet-other-user' });
    await db.insert(workspaces).values([
      { id: WS, ownerId: TEST_USER_ID, name: 'mine', settings: { fleetSwitchAtPercent: 95 } },
      { id: OTHER, ownerId: 'fleet-other-user', name: 'other', settings: {} },
    ]);
    vi.stubEnv('FLEET_ALLOWED', 'true');
    vi.stubEnv('FLEET_MULTI_ACCOUNT_ENABLED', 'true');
    vi.stubEnv('TALYN_TOKEN_KEY', randomBytes(32).toString('base64'));
    registerCloudProvider(selfHostedProvider);
    routers = [cloudProviderReadRoutes(), cloudProviderRoutes()];
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await cleanup();
  });

  it.each([false, true])('gates Gemini account creation and listing: %s', async (enabled) => {
    vi.stubEnv('ANTIGRAVITY_ENABLED', String(enabled));
    const added = await api('/selfhosted/accounts', 'POST', { workspaceId: WS, agent: 'antigravity', kind: 'gemini_key', key: 'google-key' });
    expect(added.status).toBe(enabled ? 201 : 403);
    const response = await api(`/selfhosted/accounts?workspaceId=${WS}`);
    const body = await response.json() as { data: FleetAccountsResponse };
    expect(body.data.accounts.filter((a) => a.agent === 'antigravity')).toHaveLength(enabled ? 1 : 0);
  });

  async function api(path: string, method = 'GET', body?: unknown) {
    const url = new URL(path, 'http://local');
    const idMatch = url.pathname === '/selfhosted/accounts/order'
      ? null
      : url.pathname.match(/^\/selfhosted\/accounts\/([^/]+)(\/usage\/refresh)?$/);
    const config = url.pathname === '/selfhosted/config';
    const routePath = config ? '/:type/config' : idMatch
      ? `/selfhosted/accounts/:id${idMatch[2] ?? ''}`
      : url.pathname;
    const stacks = routers as unknown as Array<{
      stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (req: Request, res: Response) => Promise<unknown> }> } }>;
    }>;
    const route = stacks
      .flatMap((r) => r.stack)
      .find((layer) => layer.route?.path === routePath && layer.route.methods[method.toLowerCase()])?.route;
    if (!route) throw new Error(`Route missing: ${method} ${routePath}`);
    const request = {
      params: config ? { type: 'selfhosted' } : idMatch ? { id: idMatch[1] } : {},
      query: Object.fromEntries(url.searchParams),
      body: body ?? {},
      user: { id: TEST_USER_ID, email: 'test@example.com', isAdmin: false },
    } as unknown as Request;
    let status = 200;
    let payload: unknown;
    const response = {
      status(code: number) { status = code; return this; },
      json(value: unknown) { payload = value; return this; },
    } as unknown as Response;
    await route.stack[0].handle(request, response);
    return { status, json: async () => payload };
  }

  async function add(kind: 'claude_oauth' | 'anthropic_key' | 'openai_key', workspaceId = WS) {
    return addFleetAccount(workspaceId, {
      kind,
      credential: kind === 'claude_oauth'
        ? { accessTokenEnc: encryptString('fake-oauth-token'), refreshTokenEnc: encryptString('fake-refresh-token'), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
        : { keyEnc: encryptString('fake-key') },
    });
  }

  it.each([94, 95, 100])('uses the threshold boundary at %i and excludes credentials', async (usedPercent) => {
    const first = await add('claude_oauth');
    const second = await add('anthropic_key');
    await setFleetAccountUsage(first.id, {
      fetchedAt: new Date().toISOString(),
      windows: [{ key: 'weekly', label: 'Weekly', usedPercent, resetsAt: null, scopeModel: 'Opus' }],
    });
    const res = await api(`/selfhosted/accounts?workspaceId=${WS}`);
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { data: FleetAccountsResponse };
    expect(payload.data.switchAtPercent).toBe(95);
    expect(payload.data.active.claude).toBe(usedPercent < 95 ? first.id : second.id);
    expect(payload.data.accounts[0].over).toBe(usedPercent >= 95);
    expect(JSON.stringify(payload)).not.toMatch(/credential|keyEnc|accessTokenEnc|scopeModel|fake-oauth-token/);
  });

  it('refreshes stale OAuth usage and keeps a fresh snapshot', async () => {
    const account = await add('claude_oauth');
    const vendor = vi.fn().mockResolvedValue(new Response(JSON.stringify({ limits: [{ kind: 'session', group: 'session', percent: 12 }] }), { status: 200 }));
    vi.stubGlobal('fetch', vendor);
    await setFleetAccountUsage(account.id, { fetchedAt: new Date().toISOString(), windows: [] });
    await api(`/selfhosted/accounts?workspaceId=${WS}`);
    expect(vendor).not.toHaveBeenCalled();
    await setFleetAccountUsage(account.id, { fetchedAt: new Date(Date.now() - 61_000).toISOString(), windows: [] });
    await api(`/selfhosted/accounts?workspaceId=${WS}`);
    expect(vendor).toHaveBeenCalledTimes(1);
  });

  it.each(['report', 'malformed', 'reconnected', 'events', 'signedOut', 'waitingForLogin', 'timeout', 'cliError'] as const)('checks Antigravity usage on demand: %s', async (scenario) => {
    vi.stubEnv('ANTIGRAVITY_ENABLED', 'true');
    vi.stubEnv('FLEET_PINNED_ENDPOINT', 'https://fleet.test');
    vi.stubEnv('FLEET_GATEWAY_TOKEN', 'fleet-test-token');
    const googleState = { files: ANTIGRAVITY_STATE_PATHS.map((path) => ({ path, contentB64: Buffer.from(path).toString('base64') })) };
    const credential = { stateEnc: encryptString(JSON.stringify(googleState)) };
    const account = await addFleetAccount(WS, { kind: 'antigravity_login', credential });
    const create = vi.spyOn(FleetClient.prototype, 'createSandbox').mockResolvedValue({ sandbox: {} as never });
    const remove = vi.spyOn(FleetClient.prototype, 'deleteSandbox').mockResolvedValue(undefined);
    vi.spyOn(FleetClient.prototype, 'readFile').mockImplementation(async (_box, path) => {
      const content = `updated-${path}`;
      return { supported: true, data: { path, content, size: Buffer.byteLength(content), binary: false, encoding: 'utf8' } };
    });
    const reset = '2026-12-05T05:30:00Z';
    const report = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [
        { id: 'five', window: '5h', remaining_fraction: 0.875, reset_time: reset },
        { id: 'week', window: 'weekly', remaining_fraction: 0 },
        { id: 'disabled', disabled: true, remaining_fraction: 0 },
      ] },
      { name: 'Claude and GPT models', buckets: [
        { id: 'week', window: 'weekly', remaining_fraction: 1 },
        { id: 'bad', remaining_fraction: 2 },
        { id: 'unknown' },
      ] },
    ] } } };
    const replacement = { stateEnc: encryptString('new login') };
    const failure = (error: string) => JSON.stringify({ conversation_id: '', status: 'ERROR', response: '', error, finished_reason: 'error' });
    const outcomes: Record<typeof scenario, FleetExecOutcome> = {
      report: { kind: 'quiet', result: { stdout: JSON.stringify(report), stderr: '', exitCode: 0 } },
      malformed: { kind: 'quiet', result: { stdout: 'unknown output', stderr: '', exitCode: 0 } },
      reconnected: { kind: 'quiet', result: { stdout: JSON.stringify(report), stderr: '', exitCode: 0 } },
      events: { kind: 'events', frame: { cursor: 3, terminal: true, events: [
        { seq: 1, at: reset, event: { type: 'exec_output', raw: { data: 'Checking quota…' } } },
        { seq: 2, at: reset, event: { type: 'exec_output', raw: { data: JSON.stringify(report) } } },
        { seq: 3, at: reset, event: { type: 'exec_exit', raw: { exitCode: 0 } } },
      ] } },
      signedOut: { kind: 'quiet', result: {
        stdout: failure('authentication failed or timed out'),
        stderr: "Error: authentication required. Run 'agy' to log in, then retry.", exitCode: 1 } },
      waitingForLogin: { kind: 'quiet', result: {
        stdout: '', stderr: 'Open https://accounts.google.com/o/oauth2/auth?state=x\nWaiting for authentication (timeout 60s)', exitCode: -1, timedOut: true } },
      timeout: { kind: 'quiet', result: { stdout: '', stderr: '', exitCode: -1, timedOut: true } },
      cliError: { kind: 'quiet', result: { stdout: failure('quota service unavailable'), stderr: '', exitCode: 1 } },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const check = vi.spyOn(FleetClient.prototype, 'quietExec').mockImplementation(async () => {
      if (scenario === 'reconnected') await updateFleetAccountCredential(account.id, replacement, { wakeResumes: false });
      return outcomes[scenario];
    });

    await api(`/selfhosted/accounts?workspaceId=${WS}`);
    expect(create).not.toHaveBeenCalled();
    const response = await api(`/selfhosted/accounts/${account.id}/usage/refresh`, 'POST');
    expect(response.status).toBe(200);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: WS, provider: 'google', googleState }));
    const box = create.mock.calls[0][0].id;
    expect(ANTIGRAVITY_USAGE_COMMAND).toEqual(['agy', '-p', '/usage', '--output-format', 'json', '--print-timeout', '45s']);
    expect(check).toHaveBeenCalledWith(box, expect.objectContaining({ cmd: ANTIGRAVITY_USAGE_COMMAND, timeoutMs: 60_000 }));
    expect(remove).toHaveBeenCalledWith(box);
    const windows = [
      { key: 'Gemini Models:five', label: 'Gemini Models · 5-hour', usedPercent: 12.5, resetsAt: '2026-12-05T05:30:00.000Z' },
      { key: 'Gemini Models:week', label: 'Gemini Models · Weekly', usedPercent: 100, resetsAt: null },
      { key: 'Claude and GPT models:week', label: 'Claude and GPT models · Weekly', usedPercent: 0, resetsAt: null },
    ];
    const failed = (error: string) => ({ fetchedAt: expect.any(String), error });
    const snapshots = {
      report: { fetchedAt: expect.any(String), windows },
      malformed: failed('Antigravity did not report quota'),
      reconnected: null,
      events: { fetchedAt: expect.any(String), windows },
      signedOut: failed('Antigravity sign-in expired. Reconnect this account'),
      waitingForLogin: failed('Antigravity sign-in expired. Reconnect this account'),
      timeout: failed('Antigravity took too long to report usage'),
      cliError: failed('Could not check Antigravity usage'),
    };
    expect(await response.json()).toMatchObject({ data: snapshots[scenario] });
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged.includes('[antigravity-usage] no quota')).toBe(!['report', 'reconnected', 'events'].includes(scenario));
    expect(logged).not.toContain('accounts.google.com');
    const payload = await (await api(`/selfhosted/accounts?workspaceId=${WS}`)).json() as { data: FleetAccountsResponse };
    expect(payload.data.accounts[0]).toMatchObject({ usage: snapshots[scenario], over: false });
    expect(payload.data.active.antigravity).toBe(account.id);
    expect(create).toHaveBeenCalledTimes(1);
    const stored = await getFleetAccountWithCredential(account.id);
    expect(stored?.credential).toHaveProperty('stateEnc');
    if (scenario === 'reconnected') {
      expect(stored?.credential).toEqual(replacement);
    } else {
      const state = decryptString((stored?.credential as typeof credential).stateEnc);
      expect(JSON.parse(state)).toEqual({ files: ANTIGRAVITY_STATE_PATHS.map((path) => ({
        path, contentB64: Buffer.from(`updated-${path}`).toString('base64'),
      })) });
    }
  });

  it('allows the first key when the multi-account flag is off, then refuses the second', async () => {
    vi.stubEnv('FLEET_MULTI_ACCOUNT_ENABLED', 'false');
    const body = { workspaceId: WS, agent: 'claude', kind: 'anthropic_key', key: 'sk-ant-api-fake' };
    expect((await api('/selfhosted/accounts', 'POST', body)).status).toBe(201);
    const second = await api('/selfhosted/accounts', 'POST', body);
    expect(second.status).toBe(403);
    expect((await second.json()) as object).toMatchObject({ code: 'multi_account_disabled' });
    expect(await listFleetAccounts(WS, 'claude')).toHaveLength(1);
  });

  it('refuses duplicate and incomplete reorder lists', async () => {
    const first = await add('anthropic_key');
    await add('anthropic_key');
    for (const ids of [[first.id], [first.id, first.id]]) {
      expect((await api('/selfhosted/accounts/order', 'PUT', { workspaceId: WS, agent: 'claude', ids })).status).toBe(400);
    }
  });

  it.each(['PATCH', 'DELETE', 'POST'])('hides another workspace account on %s', async (method) => {
    const account = await add('anthropic_key', OTHER);
    const suffix = method === 'POST' ? '/usage/refresh' : '';
    const res = await api(`/selfhosted/accounts/${account.id}${suffix}`, method, method === 'PATCH' ? { label: 'changed' } : undefined);
    expect(res.status).toBe(404);
  });

  it.each([
    ['no sign-in', null, null],
    ['a new account', { newAccount: true }, { newAccount: true }],
    ['a reconnect', 'reconnect', 'reconnect'],
    ['an older label sign-in', { label: 'Old' }, { newAccount: true }],
  ] as const)('lists the pending Claude sign-in for %s without its secrets', async (_name, option, expected) => {
    const account = await add('claude_oauth');
    if (option) {
      const body = option === 'reconnect' ? { accountId: account.id } : option;
      expect((await api('/selfhosted/claude/authorize', 'POST', { workspaceId: WS, ...body })).status).toBe(200);
    }
    const res = await api(`/selfhosted/accounts?workspaceId=${WS}`);
    const payload = (await res.json()) as { data: FleetAccountsResponse };
    if (!expected) {
      expect(payload.data.claudePending).toBeNull();
      return;
    }
    const stored = (await readSelfHostedConfig(WS))!.claudePendingAuth!;
    expect(payload.data.claudePending).toEqual({
      expiresAt: stored.expiresAt,
      signInId: stored.signInId,
      ...(expected === 'reconnect' ? { accountId: account.id } : expected),
    });
    const text = JSON.stringify(payload);
    expect(stored.signInId).toMatch(/^[0-9a-f]{32}$/);
    expect(stored.signInId).not.toBe(stored.state);
    expect(text).not.toContain(stored.state);
    expect(text).not.toContain(decryptString(stored.codeVerifierEnc));
    expect(text).not.toMatch(/codeVerifier/);
    expect(Object.keys(payload.data.claudePending!).sort()).toEqual(Object.keys({ expiresAt: 1, signInId: 1, ...(expected === 'reconnect' ? { accountId: 1 } : expected) }).sort());
  });

  it('lists no pending Claude sign-in once it has expired', async () => {
    await patchSelfHostedConfig(WS, {
      claudePendingAuth: { state: 's', codeVerifierEnc: encryptString('v'), expiresAt: new Date(Date.now() - 1000).toISOString(), newAccount: true },
    });
    const res = await api(`/selfhosted/accounts?workspaceId=${WS}`);
    expect(((await res.json()) as { data: FleetAccountsResponse }).data.claudePending).toBeNull();
  });

  it('parks a new label and a reconnect id on separate Claude sign-ins', async () => {
    const account = await add('claude_oauth');
    for (const option of [{ label: 'Second Claude' }, { accountId: account.id }]) {
      const res = await api('/selfhosted/claude/authorize', 'POST', { workspaceId: WS, ...option });
      expect(res.status).toBe(200);
      expect((await readSelfHostedConfig(WS))?.claudePendingAuth).toMatchObject(option);
    }
  });

  it.each(['label', 'accountId'] as const)('completes Claude sign-in for %s', async (target) => {
    const first = await add('claude_oauth');
    const option = target === 'label' ? { label: 'Another Claude' } : { accountId: first.id };
    const started = await api('/selfhosted/claude/authorize', 'POST', { workspaceId: WS, ...option });
    expect(started.status).toBe(200);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      access_token: 'fresh-fake-token', refresh_token: 'fresh-fake-refresh', expires_in: 3600,
      scope: 'user:inference',
    }), { status: 200 })));
    const completed = await api('/selfhosted/claude/complete', 'POST', { workspaceId: WS, code: 'fake-code', ...option });
    expect(completed.status).toBe(200);
    const all = await listFleetAccounts(WS, 'claude');
    expect(all).toHaveLength(target === 'label' ? 2 : 1);
    const changed = all.find((account) => target === 'label' ? account.label === 'Another Claude' : account.id === first.id)!;
    const stored = await getFleetAccountWithCredential(changed.id);
    expect(decryptString((stored!.credential as { accessTokenEnc: ReturnType<typeof encryptString> }).accessTokenEnc)).toBe('fresh-fake-token');
  });

  function stubClaudeToken() {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      access_token: 'fresh-fake-token', refresh_token: 'fresh-fake-refresh', expires_in: 3600,
      scope: 'user:inference',
    }), { status: 200 })));
  }

  it.each([
    ['the first account', 0, 'Claude'],
    ['a second account', 1, 'Claude 2'],
    ['a third account', 2, 'Claude 3'],
  ])('adds %s with no name and names it on the server', async (_name, existing, expected) => {
    for (let i = 0; i < existing; i++) await add('claude_oauth');
    const started = await api('/selfhosted/claude/authorize', 'POST', { workspaceId: WS, newAccount: true });
    expect(started.status).toBe(200);
    const pending = (await readSelfHostedConfig(WS))?.claudePendingAuth as Record<string, unknown>;
    expect(pending).toMatchObject({ newAccount: true });
    expect(pending).not.toHaveProperty('label');
    stubClaudeToken();
    const completed = await api('/selfhosted/claude/complete', 'POST', { workspaceId: WS, code: 'fake-code', newAccount: true });
    expect(completed.status).toBe(200);
    const all = await listFleetAccounts(WS, 'claude');
    expect(all).toHaveLength(existing + 1);
    const added = all[all.length - 1];
    expect(added).toMatchObject({ kind: 'claude_oauth', label: expected });
    expect(await completed.json()).toEqual({ success: true, data: { connected: true, accountId: added.id } });
    expect((await readSelfHostedConfig(WS))?.claudePendingAuth).toBeUndefined();
  });

  it('completes a new account without echoing newAccount, as an older client does', async () => {
    await api('/selfhosted/claude/authorize', 'POST', { workspaceId: WS, newAccount: true });
    stubClaudeToken();
    const completed = await api('/selfhosted/claude/complete', 'POST', { workspaceId: WS, code: 'fake-code' });
    expect(completed.status).toBe(200);
    expect((await listFleetAccounts(WS, 'claude')).map((account) => account.label)).toEqual(['Claude']);
  });

  it('still adds an account from a pending row that has only a label', async () => {
    await add('claude_oauth');
    await patchSelfHostedConfig(WS, {
      claudePendingAuth: {
        state: 'old-state', codeVerifierEnc: encryptString('verifier'),
        expiresAt: new Date(Date.now() + 60_000).toISOString(), label: 'Old client',
      },
    });
    stubClaudeToken();
    const completed = await api('/selfhosted/claude/complete', 'POST', { workspaceId: WS, code: 'fake-code', label: 'Old client' });
    expect(completed.status).toBe(200);
    const added = (await listFleetAccounts(WS, 'claude')).find((account) => account.label === 'Old client');
    expect(added).toBeDefined();
    expect(((await completed.json()) as { data: { accountId?: string } }).data.accountId).toBe(added!.id);
  });

  it('returns the reconnected account id', async () => {
    const first = await add('claude_oauth');
    await api('/selfhosted/claude/authorize', 'POST', { workspaceId: WS, accountId: first.id });
    stubClaudeToken();
    const completed = await api('/selfhosted/claude/complete', 'POST', { workspaceId: WS, code: 'fake-code', accountId: first.id });
    expect(((await completed.json()) as { data: { accountId?: string } }).data.accountId).toBe(first.id);
  });

  it.each([
    ['newAccount that is not a boolean', { newAccount: 'yes' }, 400],
    ['newAccount with an account id', { newAccount: true, accountId: 'own' }, 400],
    ['a blank label', { label: '   ' }, 400],
    ['a blank label with newAccount', { label: ' ', newAccount: true }, 400],
  ])('refuses a Claude sign-in with %s', async (_name, option, status) => {
    const first = await add('claude_oauth');
    const body = { workspaceId: WS, ...option, ...('accountId' in option ? { accountId: first.id } : {}) };
    const res = await api('/selfhosted/claude/authorize', 'POST', body);
    expect(res.status).toBe(status);
    expect((await readSelfHostedConfig(WS))?.claudePendingAuth).toBeUndefined();
  });

  it('refuses to finish a reconnect as a new account', async () => {
    const first = await add('claude_oauth');
    await api('/selfhosted/claude/authorize', 'POST', { workspaceId: WS, accountId: first.id });
    const res = await api('/selfhosted/claude/complete', 'POST', { workspaceId: WS, code: 'fake-code', newAccount: true });
    expect(res.status).toBe(400);
    expect(await listFleetAccounts(WS, 'claude')).toHaveLength(1);
  });

  it('gates a second unnamed Claude account behind the multi-account flag', async () => {
    vi.stubEnv('FLEET_MULTI_ACCOUNT_ENABLED', 'false');
    expect((await api('/selfhosted/claude/authorize', 'POST', { workspaceId: WS, newAccount: true })).status).toBe(200);
    await add('claude_oauth');
    const second = await api('/selfhosted/claude/authorize', 'POST', { workspaceId: WS, newAccount: true });
    expect(second.status).toBe(403);
    expect((await second.json()) as object).toMatchObject({ code: 'multi_account_disabled' });
  });

  it('names an unnamed API key account on the server', async () => {
    const body = { workspaceId: WS, agent: 'claude', kind: 'anthropic_key', key: 'sk-ant-api-fake' };
    const first = await api('/selfhosted/accounts', 'POST', body);
    const second = await api('/selfhosted/accounts', 'POST', body);
    expect(((await first.json()) as { data: { label: string } }).data.label).toBe('Claude');
    expect(((await second.json()) as { data: { label: string } }).data.label).toBe('Claude 2');
  });

  it('limits forced usage refresh to one request per 30 seconds', async () => {
    const account = await add('anthropic_key');
    const path = `/selfhosted/accounts/${account.id}/usage/refresh`;
    expect((await api(path, 'POST')).status).toBe(200);
    expect((await api(path, 'POST')).status).toBe(429);
  });

  it('lists connected agents without contacting a vendor', async () => {
    await add('claude_oauth');
    const vendor = vi.fn();
    vi.stubGlobal('fetch', vendor);
    const res = await api(`/?workspaceId=${WS}`);
    expect(res.status).toBe(200);
    expect(vendor).not.toHaveBeenCalled();
  });

  it('keeps the old PUT config body working', async () => {
    vi.stubEnv('FLEET_PINNED_ENDPOINT', 'https://fleet.example');
    vi.stubEnv('FLEET_GATEWAY_TOKEN', 'fake-gateway-key');
    vi.spyOn(FleetClient.prototype, 'listGatewaySandboxes').mockResolvedValue([]);
    const res = await api('/selfhosted/config', 'PUT', { workspaceId: WS, claudeToken: 'sk-ant-api-fake' });
    expect(res.status).toBe(200);
    expect((await listFleetAccounts(WS, 'claude')).map((account) => account.kind)).toEqual(['anthropic_key']);
  });

  it('adds and reconnects a named Codex account through PUT config', async () => {
    vi.stubEnv('FLEET_PINNED_ENDPOINT', 'https://fleet.example');
    vi.stubEnv('FLEET_GATEWAY_TOKEN', 'fake-gateway-key');
    vi.spyOn(FleetClient.prototype, 'listGatewaySandboxes').mockResolvedValue([]);
    const jwt = (value: string) => `header.${Buffer.from(JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_account_id: 'chatgpt-1' }, value,
    })).toString('base64url')}.signature`;
    const first = await api('/selfhosted/config', 'PUT', {
      workspaceId: WS, codexAccessToken: jwt('first'), codexRefreshToken: 'fake-refresh', codexLabel: 'Codex work',
    });
    expect(first.status).toBe(200);
    const [account] = await listFleetAccounts(WS, 'codex');
    expect(account.label).toBe('Codex work');
    const next = await api('/selfhosted/config', 'PUT', {
      workspaceId: WS, codexAccessToken: jwt('second'), codexRefreshToken: 'fake-refresh',
      codexAccountId: 'chatgpt-1', codexFleetAccountId: account.id,
    });
    expect(next.status).toBe(200);
    expect(await listFleetAccounts(WS, 'codex')).toHaveLength(1);
    const stored = await getFleetAccountWithCredential(account.id);
    const credential = stored!.credential as { accessTokenEnc: ReturnType<typeof encryptString>; accountId?: string };
    expect(decryptString(credential.accessTokenEnc)).toBe(jwt('second'));
    // The ChatGPT account id is a different field from the fleet account target.
    expect(credential.accountId).toBe('chatgpt-1');
  });

  describe('unnamed Codex accounts', () => {
    const jwt = (value: string) => `header.${Buffer.from(JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_account_id: 'chatgpt-1' }, value,
    })).toString('base64url')}.signature`;

    beforeEach(() => {
      vi.stubEnv('FLEET_PINNED_ENDPOINT', 'https://fleet.example');
      vi.stubEnv('FLEET_GATEWAY_TOKEN', 'fake-gateway-key');
      vi.spyOn(FleetClient.prototype, 'listGatewaySandboxes').mockResolvedValue([]);
    });

    it('adds and names each new account, and returns its id', async () => {
      const labels: string[] = [];
      for (const value of ['first', 'second']) {
        const res = await api('/selfhosted/config', 'PUT', {
          workspaceId: WS, codexAccessToken: jwt(value), codexRefreshToken: 'fake-refresh', codexNewAccount: true,
        });
        expect(res.status).toBe(200);
        const { data } = (await res.json()) as { data: { connected: boolean; accountId?: string } };
        const all = await listFleetAccounts(WS, 'codex');
        expect(data).toEqual({ connected: true, accountId: all[all.length - 1].id });
        labels.push(all[all.length - 1].label);
      }
      expect(labels).toEqual(['Codex', 'Codex 2']);
    });

    it.each([
      ['newAccount that is not a boolean', { codexNewAccount: 'yes' }],
      ['newAccount with an account id', { codexNewAccount: true, codexFleetAccountId: 'some-id' }],
    ])('refuses %s', async (_name, option) => {
      const res = await api('/selfhosted/config', 'PUT', {
        workspaceId: WS, codexAccessToken: jwt('first'), codexRefreshToken: 'fake-refresh', ...option,
      });
      expect(res.status).toBe(400);
      expect(await listFleetAccounts(WS, 'codex')).toHaveLength(0);
    });

    it('gates a second unnamed account behind the multi-account flag', async () => {
      vi.stubEnv('FLEET_MULTI_ACCOUNT_ENABLED', 'false');
      const body = { workspaceId: WS, codexAccessToken: jwt('first'), codexRefreshToken: 'fake-refresh', codexNewAccount: true };
      expect((await api('/selfhosted/config', 'PUT', body)).status).toBe(200);
      const second = await api('/selfhosted/config', 'PUT', { ...body, codexAccessToken: jwt('second') });
      expect(second.status).toBe(403);
      expect(await listFleetAccounts(WS, 'codex')).toHaveLength(1);
    });
  });

  it.each([
    ['an unknown id', '00000000-0000-0000-0000-000000000000'],
    ['a Codex target with no token', 'own'],
  ])('refuses a Codex reconnect to %s with 404', async (_name, target) => {
    vi.stubEnv('FLEET_PINNED_ENDPOINT', 'https://fleet.example');
    vi.stubEnv('FLEET_GATEWAY_TOKEN', 'fake-gateway-key');
    vi.spyOn(FleetClient.prototype, 'listGatewaySandboxes').mockResolvedValue([]);
    const jwt = (value: string) => `x.${Buffer.from(JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_account_id: 'chatgpt-1' }, value,
    })).toString('base64url')}.signature`;
    await api('/selfhosted/config', 'PUT', {
      workspaceId: WS, codexAccessToken: jwt('first'), codexRefreshToken: 'fake-refresh', codexLabel: 'Codex work',
    });
    const [account] = await listFleetAccounts(WS, 'codex');
    const res = await api('/selfhosted/config', 'PUT', target === 'own'
      ? { workspaceId: WS, codexFleetAccountId: account.id }
      : { workspaceId: WS, codexAccessToken: jwt('second'), codexRefreshToken: 'fake-refresh', codexFleetAccountId: target });
    expect(res.status).toBe(404);
  });
});
