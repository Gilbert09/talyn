import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  ACCOUNT_GATED_FLEET_MODELS,
  accountCanRunFleetModel,
  bundledFleetModelCatalog,
  fleetModelForAgentSwitch,
  isStoredFleetModelId,
  parseFleetModelCatalog,
  topFleetModelForModel,
  withAccountGatedModels,
} from '@talyn/shared';
import { createTestDb, seedUser, TEST_USER_ID } from './helpers/testDb.js';
import type { Database } from '../db/client.js';
import { workspaces as workspacesTable } from '../db/schema.js';

/**
 * Account-gated models (Mythos). Only some Claude accounts can run them, so a
 * run on one uses only an account whose model list holds it, and the picker
 * offers one only to a user who has such an account.
 */

const lock = vi.hoisted(() => ({ realPg: false, acquired: true }));
vi.mock('../db/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/client.js')>();
  return { ...actual, isRealPostgres: () => lock.realPg };
});
vi.mock('../services/advisoryLock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/advisoryLock.js')>();
  return {
    ...actual,
    tryWithAdvisoryLock: vi.fn(async (_db: unknown, _name: string, fn: () => Promise<unknown>) =>
      lock.acquired ? { acquired: true, result: await fn() } : { acquired: false },
    ),
  };
});

const accounts = await import('../services/selfHosted/accounts.js');
const selection = await import('../services/selfHosted/accountSelection.js');
const accountModels = await import('../services/selfHosted/accountModels.js');
const { fleetModelCatalogFor } = await import('../routes/models.js');
const { encryptString } = await import('../services/tokenCrypto.js');
const { _resetClaudeOauthInflight } = await import('../services/selfHosted/claudeOauth.js');

type Kind = import('../services/selfHosted/accounts.js').FleetAccountKind;
type Models = import('../services/selfHosted/accounts.js').FleetAccountModels;

const WS = 'ws1';
const MYTHOS = 'claude-mythos-5-2';
const MYTHOS_LIST = ['claude-mythos-5-2', 'claude-mythos-5-1', 'claude-opus-5-5', 'claude-haiku-4-5-20251001'];
const PLAIN_LIST = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5'];

function modelList(ids: string[], ageMs = 0, error?: string): Models {
  return { fetchedAt: new Date(Date.now() - ageMs).toISOString(), ids, ...(error ? { error } : {}) };
}

function listResponse(ids: string[], more?: { lastId: string }): Response {
  return new Response(
    JSON.stringify({ data: ids.map((id) => ({ type: 'model', id })), has_more: !!more, last_id: more?.lastId ?? null }),
    { status: 200 },
  );
}

describe('shared helpers for account-gated models', () => {
  it.each([
    ['a gated model on a list that holds it', MYTHOS_LIST, MYTHOS, true],
    ['a gated model on a list that lacks it', PLAIN_LIST, MYTHOS, false],
    ['a gated model with no list yet', null, MYTHOS, false],
    ['a gated model on an empty list', [], MYTHOS, false],
    ['a gated model listed with a date suffix', ['claude-mythos-5-20261001'], 'claude-mythos-5', true],
    ['an open model with no list', null, 'claude-opus-5-5', true],
    ['an open model on a list that lacks it', [], 'claude-sonnet-5-5', true],
    ['no model at all', null, undefined, true],
  ] as const)('%s', (_name, ids, model, expected) => {
    expect(accountCanRunFleetModel(ids, model)).toBe(expected);
  });

  it('adds only the listed gated models, right after the vendor top model', () => {
    const catalog = withAccountGatedModels(bundledFleetModelCatalog(), MYTHOS_LIST);
    const anthropic = catalog.models.filter((m) => m.provider === 'anthropic').map((m) => m.id);
    expect(anthropic.slice(0, 3)).toEqual(['claude-fable-5-2', 'claude-mythos-5-2', 'claude-mythos-5-1']);
    expect(anthropic).not.toContain('claude-mythos-5');
    expect(catalog.models.find((m) => m.id === MYTHOS)?.access).toBe('account');
    expect(catalog.defaults).toEqual(bundledFleetModelCatalog().defaults);
  });

  it('returns the same catalogue when no gated model is listed', () => {
    const catalog = bundledFleetModelCatalog();
    expect(withAccountGatedModels(catalog, PLAIN_LIST)).toBe(catalog);
  });

  it('does not add a model twice', () => {
    const once = withAccountGatedModels(bundledFleetModelCatalog(), MYTHOS_LIST);
    const twice = withAccountGatedModels(once, MYTHOS_LIST);
    expect(twice.models.filter((m) => m.id === MYTHOS)).toHaveLength(1);
  });

  it('keeps the access field through the catalogue parser', () => {
    const parsed = parseFleetModelCatalog(withAccountGatedModels(bundledFleetModelCatalog(), [MYTHOS]));
    expect(parsed?.models.find((m) => m.id === MYTHOS)?.access).toBe('account');
    expect(parsed?.models.find((m) => m.id === 'claude-opus-5-5')?.access).toBeUndefined();
  });

  it.each(ACCOUNT_GATED_FLEET_MODELS.map((m) => m.id))('accepts %s as a stored model', (id) => {
    expect(isStoredFleetModelId(id)).toBe(true);
  });

  it('maps a gated model by tier when a chat changes agent', () => {
    expect(fleetModelForAgentSwitch(MYTHOS, 'codex')).toBe('gpt-6-astra');
    expect(fleetModelForAgentSwitch(MYTHOS, 'claude')).toBe(MYTHOS);
  });

  it('escalates a gated model to the bundled top model, never to a gated one', () => {
    expect(topFleetModelForModel(MYTHOS)).toBe('claude-fable-5-2');
    expect(topFleetModelForModel('claude-sonnet-5-5')).toBe('claude-fable-5-2');
  });
});

describe('reading the model list', () => {
  it.each([
    ['a page', { data: [{ id: 'a' }, { id: 'b' }], has_more: false }, { ids: ['a', 'b'], hasMore: false, lastId: null }],
    ['a page with more', { data: [{ id: 'a' }], has_more: true, last_id: 'a' }, { ids: ['a'], hasMore: true, lastId: 'a' }],
    ['entries without an id', { data: [{}, null, { id: '' }, { id: 'c' }] }, { ids: ['c'], hasMore: false, lastId: null }],
    ['no data array', { models: [] }, null],
    ['not an object', 'nope', null],
  ] as const)('parses %s', (_name, body, expected) => {
    expect(accountModels.parseModelListPage(body)).toEqual(expected);
  });

  it('sends a subscription token on the OAuth path', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => listResponse(['claude-mythos-5-2']));
    expect(await accountModels.fetchClaudeModelIds('sk-ant-oat-x', fetchImpl)).toEqual({ ok: true, ids: ['claude-mythos-5-2'] });
    const headers = fetchImpl.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer sk-ant-oat-x');
    expect(headers['anthropic-beta']).toContain('oauth-2025-04-20');
    expect(headers['x-api-key']).toBeUndefined();
  });

  it('sends a Console key as x-api-key', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => listResponse([]));
    await accountModels.fetchClaudeModelIds('sk-ant-api-x', fetchImpl);
    const headers = fetchImpl.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('sk-ant-api-x');
    expect(headers.authorization).toBeUndefined();
  });

  it('follows the pages', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(listResponse(['a'], { lastId: 'a' }))
      .mockResolvedValueOnce(listResponse(['b']));
    expect(await accountModels.fetchClaudeModelIds('sk-ant-oat-x', fetchImpl)).toEqual({ ok: true, ids: ['a', 'b'] });
    expect(String(fetchImpl.mock.calls[1][0])).toContain('after_id=a');
  });

  it.each([
    ['an error status', async () => new Response('{}', { status: 403 }), 'the model list answered 403'],
    ['an unknown shape', async () => new Response('{"x":1}', { status: 200 }), 'the model list has an unknown shape'],
    ['a network failure', async () => { throw new Error('down'); }, 'the model list is unavailable'],
  ] as const)('reports %s', async (_name, impl, error) => {
    expect(await accountModels.fetchClaudeModelIds('sk-ant-oat-x', vi.fn<typeof fetch>(impl))).toEqual({ ok: false, error });
  });

  it.each([
    ['no list', null, true],
    ['a fresh list', modelList([], 60_000), false],
    ['a list older than six hours', modelList([], 6 * 3_600_000 + 1), true],
    ['a failed read under ten minutes old', modelList([], 60_000, 'down'), false],
    ['a failed read over ten minutes old', modelList([], 11 * 60_000, 'down'), true],
    ['an unreadable date', { fetchedAt: 'nope', ids: [] }, true],
  ] as const)('is stale with %s: %s', (_name, models, expected) => {
    expect(accountModels.accountModelsAreStale(models)).toBe(expected);
  });
});

describe('choosing an account for an account-gated model', () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let priorKey: string | undefined;
  const modelsFetch = vi.fn<typeof fetch>();
  // Usage reads answer "unknown", which is never over. They are not under test here.
  const usageFetch = vi.fn<typeof fetch>(async () => new Response('{}', { status: 500 }));

  beforeAll(() => {
    priorKey = process.env.TALYN_TOKEN_KEY;
    process.env.TALYN_TOKEN_KEY = randomBytes(32).toString('base64');
  });
  afterAll(() => {
    if (priorKey === undefined) delete process.env.TALYN_TOKEN_KEY;
    else process.env.TALYN_TOKEN_KEY = priorKey;
  });

  beforeEach(async () => {
    ({ db, cleanup } = await createTestDb());
    await seedUser(db, { id: TEST_USER_ID });
    await db.insert(workspacesTable).values({ id: WS, ownerId: TEST_USER_ID, name: 'ws', settings: {} });
    modelsFetch.mockReset();
    accountModels.setAccountModelsFetchForTests(modelsFetch);
    selection.setUsageFetchForTests(usageFetch);
    _resetClaudeOauthInflight();
    lock.realPg = false;
    lock.acquired = true;
  });
  afterEach(async () => {
    accountModels.setAccountModelsFetchForTests(undefined);
    selection.setUsageFetchForTests(undefined);
    await cleanup();
  });

  async function add(label: string, models: Models | null, kind: Kind = 'claude_oauth') {
    const credential = kind === 'claude_oauth'
      ? {
          accessTokenEnc: encryptString(`tok-${label}`),
          refreshTokenEnc: encryptString(`refresh-${label}`),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }
      : { keyEnc: encryptString(`sk-ant-api-${label}`) };
    const account = await accounts.addFleetAccount(WS, { kind, credential, label });
    if (models) await accounts.setFleetAccountModels(account.id, models);
    return account;
  }

  async function setThreshold(value: number) {
    await db.update(workspacesTable).set({ settings: { fleetSwitchAtPercent: value } as never }).where(eq(workspacesTable.id, WS));
  }

  it.each([
    ['lacks the model', modelList(PLAIN_LIST), MYTHOS, 'model'],
    ['has no list', null, MYTHOS, 'model'],
    ['lists the model', modelList(MYTHOS_LIST), MYTHOS, null],
    ['runs an open model without a list', null, 'claude-opus-5-5', null],
  ] as const)('the verdict when the account %s', (_name, models, model, reason) => {
    const account = { agent: 'claude' as const, reauthRequiredAt: null, quotaExhausted: null, usage: null, models };
    expect(selection.accountOverVerdict(account, 100, model).reason).toBe(reason);
  });

  it('says why an account was left for the model', () => {
    expect(selection.switchReasonText({ label: 'Personal' }, { reason: 'model' })).toBe('Personal cannot run this model');
  });

  it('skips a first account that cannot run the model', async () => {
    await add('A', modelList(PLAIN_LIST));
    const b = await add('B', modelList(MYTHOS_LIST));
    expect((await selection.chooseFleetAccount(WS, 'claude', { model: MYTHOS }))?.id).toBe(b.id);
    expect(modelsFetch).not.toHaveBeenCalled();
  });

  it('keeps the first account for an open model', async () => {
    const a = await add('A', modelList(PLAIN_LIST));
    await add('B', modelList(MYTHOS_LIST));
    expect((await selection.chooseFleetAccount(WS, 'claude', { model: 'claude-opus-5-5' }))?.id).toBe(a.id);
  });

  it('chooses nothing, and no fallback, when no account can run the model', async () => {
    await add('A', modelList(PLAIN_LIST));
    const picked = await selection.selectFleetAccount(WS, 'claude', { model: MYTHOS });
    expect(picked.account).toBeNull();
    expect(picked.fallback).toBeNull();
  });

  it('falls back only to an account that can run the model', async () => {
    await setThreshold(95);
    await add('A', modelList(PLAIN_LIST));
    const b = await add('B', modelList(MYTHOS_LIST));
    await accounts.setFleetAccountUsage(b.id, {
      fetchedAt: new Date().toISOString(),
      windows: [{ key: 'session', label: '5-hour', usedPercent: 99, resetsAt: null }],
    });
    const picked = await selection.selectFleetAccount(WS, 'claude', { model: MYTHOS, refresh: false });
    expect(picked.account).toBeNull();
    expect(picked.fallback?.id).toBe(b.id);
  });

  it('reads a missing list before it decides, and stores it', async () => {
    await add('A', null);
    const b = await add('B', null);
    modelsFetch.mockImplementation(async (_url, init) => {
      const auth = (init?.headers as Record<string, string>).authorization;
      return listResponse(auth === 'Bearer tok-B' ? MYTHOS_LIST : PLAIN_LIST);
    });
    expect((await selection.chooseFleetAccount(WS, 'claude', { model: MYTHOS }))?.id).toBe(b.id);
    expect((await accounts.getFleetAccount(b.id))?.models?.ids).toEqual(MYTHOS_LIST);
  });

  it('keeps the last good list when a read fails', async () => {
    const a = await add('A', modelList(MYTHOS_LIST, 7 * 3_600_000));
    modelsFetch.mockResolvedValue(new Response('{}', { status: 500 }));
    const account = (await accounts.getFleetAccount(a.id))!;
    const models = await accountModels.refreshFleetAccountModels(account);
    expect(models?.ids).toEqual(MYTHOS_LIST);
    expect(models?.error).toBe('the model list answered 500');
    expect((await selection.chooseFleetAccount(WS, 'claude', { model: MYTHOS }))?.id).toBe(a.id);
  });

  it('reads a Console key account too', async () => {
    const a = await add('K', null, 'anthropic_key');
    modelsFetch.mockResolvedValue(listResponse(MYTHOS_LIST));
    expect((await selection.chooseFleetAccount(WS, 'claude', { model: MYTHOS }))?.id).toBe(a.id);
    expect((modelsFetch.mock.calls[0][1]?.headers as Record<string, string>)['x-api-key']).toBe('sk-ant-api-K');
  });

  it('does not read lists for an open model', async () => {
    await add('A', null);
    await selection.chooseFleetAccount(WS, 'claude', { model: 'claude-opus-5-5' });
    expect(modelsFetch).not.toHaveBeenCalled();
  });

  describe('resolveRunCredential', () => {
    it('leaves a recorded account that cannot run the model', async () => {
      const a = await add('A', modelList(PLAIN_LIST));
      const b = await add('B', modelList(MYTHOS_LIST));
      expect(await selection.resolveRunCredential(WS, 'claude', { recordedAccountId: a.id, model: MYTHOS }))
        .toEqual({ token: 'tok-B', accountId: b.id });
    });

    it('keeps a recorded account that can run the model', async () => {
      await add('A', modelList(MYTHOS_LIST));
      const b = await add('B', modelList(MYTHOS_LIST));
      expect(await selection.resolveRunCredential(WS, 'claude', { recordedAccountId: b.id, model: MYTHOS }))
        .toEqual({ token: 'tok-B', accountId: b.id });
    });

    it('gives no credential when no account can run the model', async () => {
      const a = await add('A', modelList(PLAIN_LIST));
      expect(await selection.resolveRunCredential(WS, 'claude', { recordedAccountId: a.id, model: MYTHOS })).toBeNull();
      expect(await selection.resolveRunCredential(WS, 'claude', { model: MYTHOS })).toBeNull();
    });

    it('still serves any account for an open model', async () => {
      const a = await add('A', modelList(PLAIN_LIST));
      expect(await selection.resolveRunCredential(WS, 'claude', { model: 'claude-opus-5-5' }))
        .toEqual({ token: 'tok-A', accountId: a.id });
    });
  });

  describe('the catalogue for a user', () => {
    const gated = async () =>
      (await fleetModelCatalogFor(TEST_USER_ID)).models.filter((m) => m.access === 'account').map((m) => m.id);

    it('offers the gated models that an account lists', async () => {
      await add('A', modelList(PLAIN_LIST));
      await add('B', modelList(MYTHOS_LIST));
      expect(await gated()).toEqual(['claude-mythos-5-2', 'claude-mythos-5-1']);
    });

    it('offers none when no account lists one', async () => {
      await add('A', modelList(PLAIN_LIST));
      expect(await gated()).toEqual([]);
    });

    it('offers none from an account that needs a reconnect', async () => {
      const b = await add('B', modelList(MYTHOS_LIST));
      await accounts.setFleetAccountReauth(b.id);
      expect(await gated()).toEqual([]);
    });

    it("offers none from another user's workspace", async () => {
      await seedUser(db, { id: 'other-user' });
      await db.insert(workspacesTable).values({ id: 'ws2', ownerId: 'other-user', name: 'other', settings: {} });
      const other = await accounts.addFleetAccount('ws2', {
        kind: 'anthropic_key',
        credential: { keyEnc: encryptString('tok-other') },
        label: 'Other',
      });
      await accounts.setFleetAccountModels(other.id, modelList(MYTHOS_LIST));
      expect(await gated()).toEqual([]);
    });

    it('reads a list that was never read', async () => {
      await add('B', null);
      modelsFetch.mockResolvedValue(listResponse(MYTHOS_LIST));
      expect(await gated()).toEqual(['claude-mythos-5-2', 'claude-mythos-5-1']);
    });

    it('still answers when the read fails', async () => {
      await add('B', null);
      modelsFetch.mockRejectedValue(new Error('down'));
      expect(await gated()).toEqual([]);
    });
  });
});
