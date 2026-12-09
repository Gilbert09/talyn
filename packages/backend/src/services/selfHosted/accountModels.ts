// Reading which models a Claude account can run, from Anthropic's model list.
//
// Some models are open only to some organisations (Mythos: verified
// organisations only). `GET /v1/models` answers with the models of the
// credential that asks, so each account reads its own list. The list decides
// two things: whether `GET /models` offers an account-gated model to the user,
// and which accounts a run on such a model may use (`accountOverVerdict`).
//
// A failed read keeps the ids of the last good read. A vendor blip must not
// take Mythos away from an account that had it an hour ago.

import { isAccountGatedFleetModel } from '@talyn/shared';
import { runWithoutScope } from '../../db/client.js';
import { debugBus } from '../debugBus.js';
import { setFleetAccountModels, type FleetAccount, type FleetAccountModels } from './accounts.js';
import { getSelfHostedCredentials } from './credentials.js';
import { refreshOnce } from './usage.js';

/** A good list is read again after this. Entitlements change rarely. */
export const ACCOUNT_MODELS_MAX_AGE_MS = 6 * 60 * 60_000;
/** A failed read is tried again after this. */
export const ACCOUNT_MODELS_RETRY_MS = 10 * 60_000;

const MODELS_URL = 'https://api.anthropic.com/v1/models';
const MODELS_TIMEOUT_MS = 10_000;
const MAX_PAGES = 5;

type FetchImpl = typeof fetch;
let modelsFetch: FetchImpl | undefined;
export function setAccountModelsFetchForTests(fn: FetchImpl | undefined): void {
  modelsFetch = fn;
}

export type ModelListResult = { ok: true; ids: string[] } | { ok: false; error: string };

/** The ids of one page of `GET /v1/models`, or null for a shape this does not know. */
export function parseModelListPage(body: unknown): { ids: string[]; hasMore: boolean; lastId: string | null } | null {
  if (!body || typeof body !== 'object') return null;
  const { data, has_more: hasMore, last_id: lastId } = body as Record<string, unknown>;
  if (!Array.isArray(data)) return null;
  const ids = data
    .map((entry) => (entry && typeof entry === 'object' ? (entry as Record<string, unknown>).id : undefined))
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  return { ids, hasMore: hasMore === true, lastId: typeof lastId === 'string' ? lastId : null };
}

/**
 * The headers for a Claude credential. A subscription token goes on the
 * OAuth path, which wants the same Claude Code shape as `quotaProbe.ts`.
 */
function claudeHeaders(token: string): Record<string, string> {
  if (token.startsWith('sk-ant-api')) {
    return { 'x-api-key': token, 'anthropic-version': '2023-06-01' };
  }
  return {
    authorization: `Bearer ${token}`,
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
    'user-agent': 'claude-cli/2.1.280',
    'x-app': 'cli',
  };
}

/** Every model id the credential can list. */
export async function fetchClaudeModelIds(token: string, fetchImpl: FetchImpl = modelsFetch ?? fetch): Promise<ModelListResult> {
  const ids: string[] = [];
  let afterId: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `${MODELS_URL}?limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ''}`;
    let res: Response;
    try {
      res = await fetchImpl(url, { headers: claudeHeaders(token), signal: AbortSignal.timeout(MODELS_TIMEOUT_MS) });
    } catch {
      return { ok: false, error: 'the model list is unavailable' };
    }
    if (!res.ok) return { ok: false, error: `the model list answered ${res.status}` };
    const parsed = parseModelListPage(await res.json().catch(() => null));
    if (!parsed) return { ok: false, error: 'the model list has an unknown shape' };
    ids.push(...parsed.ids);
    if (!parsed.hasMore || !parsed.lastId) return { ok: true, ids };
    afterId = parsed.lastId;
  }
  return { ok: true, ids };
}

/** Whether the list must be read again. */
export function accountModelsAreStale(models: FleetAccountModels | null, now: number = Date.now()): boolean {
  if (!models) return true;
  const age = now - Date.parse(models.fetchedAt);
  if (!Number.isFinite(age)) return true;
  return age >= (models.error ? ACCOUNT_MODELS_RETRY_MS : ACCOUNT_MODELS_MAX_AGE_MS);
}

/** Only Claude accounts that need no reconnect have a list to read. */
function readsModels(account: FleetAccount): boolean {
  return account.agent === 'claude' && !account.reauthRequiredAt;
}

/**
 * The account's model list, read again when stale (or when `force`). Never
 * throws: a failed read keeps the ids it had and records the error.
 */
export async function refreshFleetAccountModels(
  account: FleetAccount,
  opts: { force?: boolean } = {},
): Promise<FleetAccountModels | null> {
  if (!readsModels(account)) return account.models;
  if (!opts.force && !accountModelsAreStale(account.models)) return account.models;
  // Not in the caller's owner scope: the promise is shared by every caller, as
  // for the usage refresh in `accountUsage.ts`.
  return refreshOnce(`fleet-models:${account.id}`, () => runWithoutScope(async () => {
    const fetchedAt = new Date().toISOString();
    let result: ModelListResult;
    try {
      const creds = await getSelfHostedCredentials(account.workspaceId, {
        agent: 'claude',
        claudeAccountId: account.id,
        accountFilter: (a) => a.agent !== 'claude' || a.id === account.id,
      });
      const token = creds?.claudeAccountId === account.id ? creds.claudeToken : undefined;
      result = token ? await fetchClaudeModelIds(token) : { ok: false, error: 'no credential' };
    } catch {
      result = { ok: false, error: 'the model list is unavailable' };
    }
    const models: FleetAccountModels = result.ok
      ? { fetchedAt, ids: [...new Set(result.ids)] }
      : { fetchedAt, ids: account.models?.ids ?? [], error: result.error };
    await setFleetAccountModels(account.id, models).catch(() => undefined);
    debugBus.recordEvent({
      service: 'fleet',
      action: 'account_models',
      summary: result.ok
        ? `account ${account.id.slice(0, 8)} lists ${models.ids.length} models`
        : `account ${account.id.slice(0, 8)} model list failed: ${result.error}`,
      workspaceId: account.workspaceId,
      ok: result.ok,
    });
    return models;
  })).catch(() => account.models);
}

/**
 * The accounts with a model list fresh enough for a run on `model`. Only an
 * account-gated model needs one, so any other model reads nothing.
 */
export async function withModelsForRun<T extends FleetAccount>(accounts: T[], model: string | undefined): Promise<T[]> {
  if (!isAccountGatedFleetModel(model)) return accounts;
  return Promise.all(accounts.map(async (account) => ({
    ...account,
    models: await refreshFleetAccountModels(account),
  })));
}
