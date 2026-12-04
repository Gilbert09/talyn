import { randomBytes } from 'node:crypto';
import type { Request, Response, Router } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodexDevicePollResult, CodexDeviceSignIn, FleetAccountsResponse } from '@talyn/shared';
import { createTestDb, seedUser, TEST_USER_ID } from '../helpers/testDb.js';
import type { Database } from '../../db/client.js';
import { workspaces } from '../../db/schema.js';
import { cloudProviderReadRoutes, cloudProviderRoutes } from '../../routes/cloudProviders.js';
import { addFleetAccount, getFleetAccount, getFleetAccountWithCredential, listFleetAccounts, setFleetAccountReauth } from '../../services/selfHosted/accounts.js';
import { patchSelfHostedConfig, readSelfHostedConfig } from '../../services/selfHosted/credentials.js';
import { CODEX_DEVICE_TOKEN_URL, CODEX_DEVICE_USERCODE_URL, idTokenAccountId, secondsUntilExp } from '../../services/selfHosted/codexDeviceAuth.js';
import { CODEX_TOKEN_URL } from '../../services/selfHosted/codexOauth.js';
import { decryptString, encryptString } from '../../services/tokenCrypto.js';
import { debugBus } from '../../services/debugBus.js';

const { agentConnected } = vi.hoisted(() => ({ agentConnected: vi.fn() }));
vi.mock('../../services/analytics.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  captureAgentConnected: agentConnected,
}));

const WS = 'codex-device-ws';
const DEVICE_ID = 'deviceauth_secret_123';
const USER_CODE = 'ABCD-EFGH';
const VERIFIER = 'verifier_secret_456';
const AUTH_CODE = 'authcode_secret_789';
const REFRESH = 'refresh_secret_abc';

function jwt(payload: Record<string, unknown>): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc(payload)}.sig`;
}

const EXP = Math.floor(Date.now() / 1000) + 2 * 3600;
const ACCESS = jwt({ exp: EXP, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-from-access' } });

type Reply = { status: number; body?: unknown } | Error;

describe('Codex device-code sign-in', () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let routers: Router[];
  let replies: Record<string, Reply[]>;
  let calls: Array<{ url: string; body: string }>;

  beforeEach(async () => {
    ({ db, cleanup } = await createTestDb());
    await seedUser(db, { id: TEST_USER_ID });
    await db.insert(workspaces).values([{ id: WS, ownerId: TEST_USER_ID, name: 'mine', settings: {} }]);
    vi.stubEnv('FLEET_ALLOWED', 'true');
    vi.stubEnv('FLEET_MULTI_ACCOUNT_ENABLED', 'true');
    vi.stubEnv('TALYN_TOKEN_KEY', randomBytes(32).toString('base64'));
    agentConnected.mockReset();
    routers = [cloudProviderReadRoutes(), cloudProviderRoutes()];
    calls = [];
    replies = {
      [CODEX_DEVICE_USERCODE_URL]: [{ status: 200, body: { device_auth_id: DEVICE_ID, user_code: USER_CODE, interval: '5' } }],
      [CODEX_DEVICE_TOKEN_URL]: [],
      [CODEX_TOKEN_URL]: [{ status: 200, body: { access_token: ACCESS, refresh_token: REFRESH, id_token: jwt({}) } }],
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: String(init?.body ?? '') });
      const queue = replies[url];
      const reply = queue && (queue.length > 1 ? queue.shift() : queue[0]);
      if (!reply) throw new Error(`unexpected fetch ${url}`);
      if (reply instanceof Error) throw reply;
      return new Response(reply.body === undefined ? '' : JSON.stringify(reply.body), { status: reply.status });
    }));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await cleanup();
  });

  async function api(path: string, method = 'GET', body?: unknown) {
    const url = new URL(path, 'http://local');
    const stacks = routers as unknown as Array<{
      stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (req: Request, res: Response) => Promise<unknown> }> } }>;
    }>;
    const route = stacks
      .flatMap((r) => r.stack)
      .find((layer) => layer.route?.path === url.pathname && layer.route.methods[method.toLowerCase()])?.route;
    if (!route) throw new Error(`Route missing: ${method} ${url.pathname}`);
    const request = {
      params: {},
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
    return { status, body: payload as { success: boolean; code?: string; error?: string; data?: unknown }, text: JSON.stringify(payload) };
  }

  const start = (extra: Record<string, unknown> = {}) =>
    api('/selfhosted/codex/device/start', 'POST', { workspaceId: WS, ...extra });
  const poll = (pollId: string) =>
    api('/selfhosted/codex/device/poll', 'POST', { workspaceId: WS, pollId });
  const startedPollId = async (extra: Record<string, unknown> = {}) =>
    ((await start(extra)).body.data as CodexDeviceSignIn).pollId;
  const pending = async () => (await readSelfHostedConfig(WS))?.codexDevicePending;
  /** Pretend the last upstream poll was long ago, so the next one may go out. */
  const pollDue = async () => {
    const stored = await pending();
    if (stored) await patchSelfHostedConfig(WS, { codexDevicePending: { ...stored, lastPolledAt: new Date(0).toISOString() } });
  };
  const upstreamPolls = () => urlsCalled().filter((u) => u === CODEX_DEVICE_TOKEN_URL).length;
  const urlsCalled = () => calls.map((c) => c.url);
  const expectNoSecrets = (text: string) => {
    for (const secret of [DEVICE_ID, VERIFIER, AUTH_CODE, REFRESH, ACCESS, 'deviceAuthIdEnc']) {
      expect(text).not.toContain(secret);
    }
  };

  describe('start', () => {
    it('stores the encrypted device id and answers with the code only', async () => {
      const res = await start();
      expect(res.status).toBe(200);
      const data = res.body.data as CodexDeviceSignIn & { reused: boolean };
      expect(data).toMatchObject({
        userCode: USER_CODE,
        verificationUrl: 'https://auth.openai.com/codex/device',
        intervalSec: 5,
        reused: false,
      });
      expect(Date.parse(data.expiresAt) - Date.now()).toBeGreaterThan(14 * 60_000);
      expectNoSecrets(res.text);
      const stored = await pending();
      expect(stored?.pollId).toBe(data.pollId);
      expect(decryptString(stored!.deviceAuthIdEnc)).toBe(DEVICE_ID);
      expect(JSON.parse(calls[0].body)).toEqual({ client_id: 'app_EMoamEEZ73f0CkXaXp7hrann' });
    });

    it.each([
      ['device code login is off', { status: 404 }, 409, 'codex_device_auth_disabled'],
      ['OpenAI fails', { status: 500, body: { error: 'boom' } }, 502, 'codex_device_auth_failed'],
      ['the answer has no device id', { status: 200, body: { user_code: USER_CODE } }, 502, 'codex_device_auth_failed'],
      ['the network fails', new Error('socket hang up'), 502, 'codex_device_auth_failed'],
    ] as const)('refuses when %s', async (_name, reply, status, code) => {
      replies[CODEX_DEVICE_USERCODE_URL] = [reply as Reply];
      const res = await start();
      expect(res.status).toBe(status);
      expect(res.body.code).toBe(code);
      if (code === 'codex_device_auth_disabled') expect(res.body.error).toMatch(/device code login/);
      expect(await pending()).toBeUndefined();
    });

    it.each([
      ['a number', 7, 7],
      ['a missing value', undefined, 5],
      ['garbage', 'soon', 5],
    ])('reads the interval from %s', async (_name, interval, expected) => {
      replies[CODEX_DEVICE_USERCODE_URL] = [{ status: 200, body: { device_auth_id: DEVICE_ID, usercode: USER_CODE, interval } }];
      const data = (await start()).body.data as CodexDeviceSignIn;
      expect(data.intervalSec).toBe(expected);
      expect(data.userCode).toBe(USER_CODE);
    });

    it('hands back the live code on a second press, and a new one on restart', async () => {
      const first = await startedPollId();
      const again = await start();
      expect((again.body.data as { pollId: string; reused: boolean })).toMatchObject({ pollId: first, reused: true });
      expect(urlsCalled().filter((u) => u === CODEX_DEVICE_USERCODE_URL)).toHaveLength(1);
      const restarted = await startedPollId({ restart: true });
      expect(restarted).not.toBe(first);
    });

    it('stores one code when two starts race, and both answer with it', async () => {
      replies[CODEX_DEVICE_USERCODE_URL] = [
        { status: 200, body: { device_auth_id: 'dev-a', user_code: 'AAAA-AAAA', interval: '5' } },
        { status: 200, body: { device_auth_id: 'dev-b', user_code: 'BBBB-BBBB', interval: '5' } },
      ];
      const [a, b] = await Promise.all([start(), start()]);
      const stored = await pending();
      expect((a.body.data as CodexDeviceSignIn).pollId).toBe(stored?.pollId);
      expect((b.body.data as CodexDeviceSignIn).pollId).toBe(stored?.pollId);
      expect((a.body.data as CodexDeviceSignIn).userCode).toBe((b.body.data as CodexDeviceSignIn).userCode);
    });

    it('a start for another target replaces the live code', async () => {
      const first = await startedPollId();
      const added = await startedPollId({ newAccount: true });
      expect(added).not.toBe(first);
      expect((await pending())?.newAccount).toBe(true);
    });

    it.each([
      ['an unknown account', { accountId: 'nope' }, 404],
      ['both a reconnect and a new account', { accountId: 'x', newAccount: true }, 400],
      ['a label that is not a string', { label: 3 }, 400],
    ])('refuses %s', async (_name, body, status) => {
      expect((await start(body)).status).toBe(status);
      expect(urlsCalled()).toHaveLength(0);
    });

    it('refuses a second account when multiple accounts are off', async () => {
      vi.stubEnv('FLEET_MULTI_ACCOUNT_ENABLED', 'false');
      await addFleetAccount(WS, { kind: 'openai_key', credential: { keyEnc: encryptString('sk-x') } });
      const res = await start({ newAccount: true });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('multi_account_disabled');
    });

    it('shows the live sign-in on the accounts list without the device id', async () => {
      const pollId = await startedPollId();
      const res = await api(`/selfhosted/accounts?workspaceId=${WS}`);
      const data = res.body.data as FleetAccountsResponse;
      expect(data.codexDevicePending).toMatchObject({ pollId, userCode: USER_CODE, intervalSec: 5 });
      expectNoSecrets(res.text);
    });

    it.each([
      ['another sign-in', { pollId: 'not-it' }, 200],
      ['no pollId', {}, 400],
    ])('cancel leaves the live sign-in alone for %s', async (_name, body, status) => {
      const pollId = await startedPollId();
      expect((await api('/selfhosted/codex/device/cancel', 'POST', { workspaceId: WS, ...body })).status).toBe(status);
      expect((await pending())?.pollId).toBe(pollId);
    });

    it('cancel clears the live sign-in it names', async () => {
      const pollId = await startedPollId();
      const res = await api('/selfhosted/codex/device/cancel', 'POST', { workspaceId: WS, pollId });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ cleared: true });
      expect(await pending()).toBeUndefined();
      const listed = await api(`/selfhosted/accounts?workspaceId=${WS}`);
      expect((listed.body.data as FleetAccountsResponse).codexDevicePending).toBeNull();
    });
  });

  describe('poll', () => {
    it.each([403, 404, 503])('reads %i as still pending and keeps the sign-in', async (status) => {
      const pollId = await startedPollId();
      replies[CODEX_DEVICE_TOKEN_URL] = [{ status }];
      const res = await poll(pollId);
      expect(res.body.data).toEqual({ status: 'pending' });
      expect((await pending())?.pollId).toBe(pollId);
      expect(JSON.parse(calls.at(-1)!.body)).toEqual({ device_auth_id: DEVICE_ID, user_code: USER_CODE });
    });

    it('makes one upstream poll per interval however often it is asked', async () => {
      const pollId = await startedPollId();
      replies[CODEX_DEVICE_TOKEN_URL] = [{ status: 403 }];
      await poll(pollId);
      await poll(pollId);
      await Promise.all([poll(pollId), poll(pollId)]);
      expect(upstreamPolls()).toBe(1);
      expect((await pending())?.lastPolledAt).toBeTruthy();
      await pollDue();
      await poll(pollId);
      expect(upstreamPolls()).toBe(2);
    });

    it('slows down on a 429 and says the new interval', async () => {
      const recordEvent = vi.spyOn(debugBus, 'recordEvent');
      const pollId = await startedPollId();
      replies[CODEX_DEVICE_TOKEN_URL] = [{ status: 429, body: { error: 'slow_down' } }];
      const res = await poll(pollId);
      expect(res.body.data).toEqual({ status: 'pending', intervalSec: 10 });
      expect((await pending())?.intervalSec).toBe(10);
      expect(recordEvent).toHaveBeenCalledWith(expect.objectContaining({ service: 'codex_oauth', action: 'device_slow_down' }));
      await pollDue();
      await poll(pollId);
      expect((await pending())?.intervalSec).toBe(15);
    });

    it('reads a network failure as still pending', async () => {
      const pollId = await startedPollId();
      replies[CODEX_DEVICE_TOKEN_URL] = [new Error('ECONNRESET')];
      expect((await poll(pollId)).body.data).toEqual({ status: 'pending' });
    });

    const authorize = () => {
      replies[CODEX_DEVICE_TOKEN_URL] = [{ status: 200, body: { authorization_code: AUTH_CODE, code_challenge: 'c', code_verifier: VERIFIER } }];
    };

    it('saves the account, clears the pending sign-in and fires the event', async () => {
      const pollId = await startedPollId();
      authorize();
      const res = await poll(pollId);
      const data = res.body.data as CodexDevicePollResult;
      expect(data.status).toBe('complete');
      expectNoSecrets(res.text);
      expect(await pending()).toBeUndefined();

      const exchange = calls.find((c) => c.url === CODEX_TOKEN_URL)!;
      expect(Object.fromEntries(new URLSearchParams(exchange.body))).toEqual({
        grant_type: 'authorization_code',
        client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
        code: AUTH_CODE,
        redirect_uri: 'https://auth.openai.com/deviceauth/callback',
        code_verifier: VERIFIER,
      });

      const [account] = await listFleetAccounts(WS, 'codex');
      expect(account).toMatchObject({ id: data.accountId, kind: 'codex_oauth' });
      const stored = await getFleetAccountWithCredential(account.id);
      const credential = stored!.credential as { accessTokenEnc: Parameters<typeof decryptString>[0]; accountId: string; expiresAt: string };
      expect(decryptString(credential.accessTokenEnc)).toBe(ACCESS);
      expect(credential.accountId).toBe('acct-from-access');
      expect(Math.abs(Date.parse(credential.expiresAt) - EXP * 1000)).toBeLessThan(5_000);
      expect(agentConnected).toHaveBeenCalledWith(WS, { agent: 'codex', kind: 'codex_oauth', method: 'codex_device', reconnect: false });

      // A late poll for the same sign-in still reads complete.
      expect((await poll(pollId)).body.data).toEqual({ status: 'complete', accountId: account.id });
    });

    it('reads the account id from the id token when the access token has none', async () => {
      const pollId = await startedPollId();
      authorize();
      replies[CODEX_TOKEN_URL] = [{ status: 200, body: {
        access_token: jwt({ exp: EXP }),
        refresh_token: REFRESH,
        id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-from-id' } }),
      } }];
      expect(((await poll(pollId)).body.data as CodexDevicePollResult).status).toBe('complete');
      const [account] = await listFleetAccounts(WS, 'codex');
      const stored = await getFleetAccountWithCredential(account.id);
      expect((stored!.credential as { accountId: string }).accountId).toBe('acct-from-id');
    });

    it('reconnects the targeted account and clears its reauth mark', async () => {
      const existing = await addFleetAccount(WS, {
        kind: 'codex_oauth',
        credential: { accessTokenEnc: encryptString('old'), refreshTokenEnc: encryptString('old'), accountId: 'a', expiresAt: new Date().toISOString() },
      });
      await setFleetAccountReauth(existing.id);
      const pollId = await startedPollId({ accountId: existing.id });
      authorize();
      const data = (await poll(pollId)).body.data as CodexDevicePollResult;
      expect(data).toEqual({ status: 'complete', accountId: existing.id });
      expect((await getFleetAccount(existing.id))?.reauthRequiredAt).toBeFalsy();
      expect(await listFleetAccounts(WS, 'codex')).toHaveLength(1);
      expect(agentConnected).toHaveBeenCalledWith(WS, expect.objectContaining({ method: 'codex_device', reconnect: true }));
    });

    it('adds a new account beside the first one', async () => {
      await addFleetAccount(WS, { kind: 'openai_key', credential: { keyEnc: encryptString('sk-x') } });
      const pollId = await startedPollId({ newAccount: true });
      authorize();
      expect(((await poll(pollId)).body.data as CodexDevicePollResult).status).toBe('complete');
      expect((await listFleetAccounts(WS, 'codex')).map((a) => a.kind).sort()).toEqual(['codex_oauth', 'openai_key']);
    });

    it('answers expired for an old sign-in without asking OpenAI', async () => {
      const pollId = await startedPollId();
      const stored = (await pending())!;
      await patchSelfHostedConfig(WS, { codexDevicePending: { ...stored, expiresAt: new Date(Date.now() - 1000).toISOString() } });
      const before = calls.length;
      const res = await poll(pollId);
      expect((res.body.data as CodexDevicePollResult).status).toBe('expired');
      expect(calls.length).toBe(before);
      expect(await pending()).toBeUndefined();
    });

    it.each([
      ['declined', { status: 401, body: { error: 'authorization_declined' } }, /declined/],
      ['refused', { status: 400, body: { error: 'bad_request' } }, /HTTP 400/],
      ['answered without a code', { status: 200, body: {} }, /without a code/],
    ])('answers denied when the sign-in was %s and clears it', async (_name, reply, message) => {
      const pollId = await startedPollId();
      replies[CODEX_DEVICE_TOKEN_URL] = [reply];
      const data = (await poll(pollId)).body.data as CodexDevicePollResult;
      expect(data.status).toBe('denied');
      expect(data.error).toMatch(message);
      expect(await pending()).toBeUndefined();
      expect(urlsCalled()).not.toContain(CODEX_TOKEN_URL);
    });

    it('answers expired for a different pollId and keeps the live sign-in', async () => {
      const pollId = await startedPollId();
      const res = await poll('not-the-poll-id');
      expect((res.body.data as CodexDevicePollResult).status).toBe('expired');
      expect((await pending())?.pollId).toBe(pollId);
      expect(urlsCalled()).not.toContain(CODEX_DEVICE_TOKEN_URL);
    });

    it.each([
      ['refused', { status: 400, body: { error: 'invalid_request', error_description: 'nope' } }],
      ['down', { status: 503, body: { error: 'unavailable' } }],
      ['unreachable', new Error('socket hang up')],
    ] as const)('answers failed with "Start again" when the exchange is %s, and keeps no secret in the answer', async (_name, reply) => {
      const pollId = await startedPollId();
      authorize();
      replies[CODEX_TOKEN_URL] = [reply as Reply];
      const res = await poll(pollId);
      expect((res.body.data as CodexDevicePollResult).status).toBe('failed');
      expect((res.body.data as CodexDevicePollResult).error).toMatch(/Start again/);
      expectNoSecrets(res.text);
      expect(await listFleetAccounts(WS, 'codex')).toHaveLength(0);
      expect(agentConnected).not.toHaveBeenCalled();
    });

    it('says what is wrong, without codex login, when no account id comes back', async () => {
      const pollId = await startedPollId();
      authorize();
      replies[CODEX_TOKEN_URL] = [{ status: 200, body: { access_token: jwt({ exp: EXP }), refresh_token: REFRESH, id_token: jwt({}) } }];
      const data = (await poll(pollId)).body.data as CodexDevicePollResult;
      expect(data.status).toBe('failed');
      expect(data.error).toMatch(/did not say which ChatGPT account/);
      expect(data.error).not.toMatch(/codex login/);
      expect(await listFleetAccounts(WS, 'codex')).toHaveLength(0);
    });

    it('checks again that a second account may be added before it exchanges the code', async () => {
      await addFleetAccount(WS, { kind: 'openai_key', credential: { keyEnc: encryptString('sk-x') } });
      const pollId = await startedPollId({ newAccount: true });
      vi.stubEnv('FLEET_MULTI_ACCOUNT_ENABLED', 'false');
      authorize();
      const data = (await poll(pollId)).body.data as CodexDevicePollResult;
      expect(data).toMatchObject({ status: 'failed', error: 'Adding more accounts is turned off for this workspace.' });
      expect(urlsCalled()).not.toContain(CODEX_TOKEN_URL);
      expect(await pending()).toBeUndefined();
    });

    it('exchanges the single-use code once when two polls race', async () => {
      const pollId = await startedPollId();
      authorize();
      const results = await Promise.all([poll(pollId), poll(pollId)]);
      const statuses = results.map((r) => (r.body.data as CodexDevicePollResult).status).sort();
      expect(statuses).toEqual(['complete', 'pending']);
      expect(upstreamPolls()).toBe(1);
      expect(urlsCalled().filter((u) => u === CODEX_TOKEN_URL)).toHaveLength(1);
      expect(await listFleetAccounts(WS, 'codex')).toHaveLength(1);
      expect(agentConnected).toHaveBeenCalledTimes(1);
      expect(((await poll(pollId)).body.data as CodexDevicePollResult).status).toBe('complete');
    });
  });

  describe('mounting', () => {
    const paths = (router: Router) => (router as unknown as { stack: Array<{ route?: { path: string } }> }).stack
      .map((layer) => layer.route?.path).filter(Boolean);
    it.each(['/selfhosted/codex/device/start', '/selfhosted/codex/device/poll', '/selfhosted/codex/device/cancel'])(
      '%s is on the router mounted before ownerScope, so no transaction is open while OpenAI answers',
      (path) => {
        expect(paths(cloudProviderReadRoutes())).toContain(path);
        expect(paths(cloudProviderRoutes())).not.toContain(path);
      },
    );
  });

  describe('token claims', () => {
    it.each([
      ['nested claim', jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'n' } }), 'n'],
      ['top-level claim', jwt({ chatgpt_account_id: 't' }), 't'],
      ['no claim', jwt({}), undefined],
      ['not a token', 'garbage', undefined],
      ['nothing', undefined, undefined],
    ])('reads the id token account from a %s', (_name, token, expected) => {
      expect(idTokenAccountId(token)).toBe(expected);
    });

    it.each([
      ['a future exp', jwt({ exp: 2_000 }), 1_000],
      ['a past exp', jwt({ exp: 500 }), undefined],
      ['no exp', jwt({}), undefined],
      ['garbage', 'x', undefined],
    ])('reads seconds left from %s', (_name, token, expected) => {
      expect(secondsUntilExp(token, 1_000_000)).toBe(expected);
    });
  });
});
