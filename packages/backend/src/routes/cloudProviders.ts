import { startAntigravityLogin, completeAntigravityLogin, cancelAntigravityLogin, getAntigravityLoginStatus } from '../services/selfHosted/antigravityLogin.js';
import { WorkbenchError } from '../services/workbenches/errors.js';
import { Router, type Request, type Response } from 'express';
import { DEFAULT_FLEET_SWITCH_AT_PERCENT, cloudProviderRank, type ClaudePendingSignIn, type CloudProviderType, type ApiResponse, type FleetAgent, type FleetAccountView, type FleetAccountsResponse } from '@talyn/shared';
import { randomBytes } from 'crypto';
import { and, eq, sql } from 'drizzle-orm';
import { getDbClient } from '../db/client.js';
import { integrations as integrationsTable, workspaces as workspacesTable } from '../db/schema.js';
import { captureAgentConnected, captureWorkspaceEvent } from '../services/analytics.js';
import { assertUser, handleAccessError, requireWorkspaceAccess } from '../middleware/auth.js';
import { ClaudeOAuthError, ClaudeReauthRequiredError, buildAuthorizeUrl, challengeForVerifier, exchangeCode, splitPastedCode } from '../services/selfHosted/claudeOauth.js';
import {
  patchSelfHostedConfig,
  readSelfHostedConfig,
} from '../services/selfHosted/credentials.js';
import { createPkcePair } from '../services/posthogCode/oauth.js';
import { getPostHogCodeCredentials } from '../services/posthogCode/credentials.js';
import { decryptString, encryptString } from '../services/tokenCrypto.js';

/**
 * How long a half-finished Claude sign-in stays valid.
 *
 * Short enough that an abandoned attempt does not leave a usable verifier lying
 * in the row, long enough for what the user is actually being asked to do — and
 * the first version budgeted ten minutes for that, which measured the wrong
 * thing. It is not "approve a prompt": a new user opens Anthropic, signs in or
 * creates an account, clears 2FA, picks an organisation, and only then gets a
 * code to copy back. Half an hour covers that without being an eternity for a
 * secret at rest, and the failure it prevents is the one that reads as the flow
 * being broken rather than as having taken too long.
 *
 * Expiry clears the row, so a user who does overrun is told to start again and
 * can — which is only true since the authorize leg started creating the row it
 * writes to. See `patchSelfHostedConfig`.
 */
const PENDING_AUTH_TTL_MS = 30 * 60_000;

/** Opaque, single-use, and only ever compared against what we minted. */
function randomState(): string {
  return randomBytes(16).toString('hex');
}

interface PendingClaudeAuth {
  state: string;
  /** Not a secret: names the sign-in for cancel and resume. */
  signInId?: string;
  codeVerifierEnc: Parameters<typeof decryptString>[0];
  expiresAt: string;
  accountId?: string;
  label?: string;
  newAccount?: boolean;
}

/** The stored half-finished sign-in, or null when there is none or it has expired. */
async function livePendingClaudeAuth(workspaceId: string): Promise<PendingClaudeAuth | null> {
  const pending = (await readSelfHostedConfig(workspaceId))?.claudePendingAuth as PendingClaudeAuth | undefined;
  return pending && Date.parse(pending.expiresAt) > Date.now() ? pending : null;
}

/**
 * What a client may know about a live sign-in. Read in SQL so the verifier and
 * the state never leave the database on the accounts poll, which runs every 60 s.
 */
async function pendingClaudeSignInView(workspaceId: string): Promise<ClaudePendingSignIn | null> {
  const [row] = await getDbClient()
    .select({
      expiresAt: sql<string | null>`${integrationsTable.config} -> 'claudePendingAuth' ->> 'expiresAt'`,
      signInId: sql<string | null>`${integrationsTable.config} -> 'claudePendingAuth' ->> 'signInId'`,
      accountId: sql<string | null>`${integrationsTable.config} -> 'claudePendingAuth' ->> 'accountId'`,
      adds: sql<boolean | null>`(${integrationsTable.config} -> 'claudePendingAuth' ->> 'newAccount') = 'true'
        OR (${integrationsTable.config} -> 'claudePendingAuth' ->> 'label') IS NOT NULL`,
    })
    .from(integrationsTable)
    .where(and(eq(integrationsTable.workspaceId, workspaceId), eq(integrationsTable.type, 'selfhosted'), eq(integrationsTable.enabled, true)))
    .limit(1);
  if (!row?.expiresAt || !(Date.parse(row.expiresAt) > Date.now())) return null;
  return {
    expiresAt: row.expiresAt,
    ...(row.signInId ? { signInId: row.signInId } : {}),
    ...(row.accountId ? { accountId: row.accountId } : {}),
    ...(row.adds ? { newAccount: true } : {}),
  };
}

/**
 * Push a live sign-in's expiry out, only while it is still the sign-in with
 * `state`. A `/complete` that cleared it in the meantime wins: the row is not
 * brought back.
 */
export async function extendPendingClaudeAuth(workspaceId: string, state: string, expiresAt: string): Promise<boolean> {
  const rows = await getDbClient()
    .update(integrationsTable)
    .set({ config: sql`jsonb_set(${integrationsTable.config}, '{claudePendingAuth,expiresAt}', to_jsonb(${expiresAt}::text))`, updatedAt: new Date() })
    .where(and(eq(integrationsTable.workspaceId, workspaceId), eq(integrationsTable.type, 'selfhosted'),
      sql`${integrationsTable.config} -> 'claudePendingAuth' ->> 'state' = ${state}`))
    .returning({ id: integrationsTable.id });
  return rows.length > 0;
}

function pendingAuthorizeUrl(pending: PendingClaudeAuth): string {
  return buildAuthorizeUrl({ codeChallenge: challengeForVerifier(decryptString(pending.codeVerifierEnc)), state: pending.state });
}
import { getCloudProvider, listCloudProviders } from '../services/cloudProviders/registry.js';
import { CodexDeviceAuthError, cancelCodexDeviceAuth, codexDevicePendingView, pollCodexDeviceAuth, startCodexDeviceAuth } from '../services/selfHosted/codexDeviceAuth.js';
import {
  ensureCloudEnvironment,
  notifyProviderConnected,
} from '../services/cloudProviders/environment.js';
import { fleetRefusalReason, workspaceMayUseFleet } from '../services/cloudProviders/fleetAccess.js';
import { fleetAgentStatus } from '../services/selfHosted/credentials.js';
import { clearExhaustedAgent } from '../services/selfHosted/exhaustedQuota.js';
import { clearExhaustedAccount, isHeldBack, probeAfter } from '../services/selfHosted/exhaustedQuota.js';
import { addFleetAccount, getFleetAccount, listFleetAccounts, removeFleetAccount, reorderFleetAccounts, updateFleetAccountCredential, updateFleetAccountLabel, FleetAccountError, type FleetAccount } from '../services/selfHosted/accounts.js';
import { refreshFleetAccountUsage } from '../services/selfHosted/accountUsage.js';
import { refreshFleetAccountModels } from '../services/selfHosted/accountModels.js';
import { isOverThreshold } from '../services/selfHosted/usage.js';
import { workspaceHasFeature } from '../services/featureFlags.js';
import {
  refusesNewPostHogCodeConnection,
  sendPostHogCodeRetired,
} from '../services/posthogCodeRetirement.js';
import { fleetApiKeyError } from '../services/cloudProviders/selfhosted/provider.js';

async function mayAddAccount(workspaceId: string, agent: FleetAgent): Promise<boolean> {
  const existing = await listFleetAccounts(workspaceId, agent);
  return existing.length === 0 || (await workspaceHasFeature('fleetMultiAccount', workspaceId)).enabled;
}

async function accountForCaller(req: Request, res: Response): Promise<FleetAccount | null> {
  const account = await getFleetAccount(req.params.id);
  if (account) {
    try {
      await requireWorkspaceAccess(req, account.workspaceId);
      return account;
    } catch { /* Hide account ids from other workspaces. */ }
  }
  res.status(404).json({ success: false, error: 'Account not found' });
  return null;
}

function toFleetAccountView(account: FleetAccount, threshold: number): FleetAccountView {
  const held = account.quotaExhausted && isHeldBack(account.quotaExhausted)
    ? { until: account.agent === 'antigravity' ? account.quotaExhausted.resetsAt ?? null : new Date(probeAfter(account.quotaExhausted)).toISOString() }
    : null;
  const usage = account.usage && 'windows' in account.usage
    ? { fetchedAt: account.usage.fetchedAt, windows: account.usage.windows.map(({ key, label, usedPercent, resetsAt }) => ({ key, label, usedPercent, resetsAt })) }
    : account.usage;
  const needsReauth = Boolean(account.reauthRequiredAt);
  const overUsage = account.agent !== 'antigravity' && account.usage && 'windows' in account.usage
    && isOverThreshold(account.usage.windows, threshold);
  return {
    id: account.id, agent: account.agent, kind: account.kind, label: account.label,
    priority: account.priority, needsReauth, held, usage,
    over: needsReauth || Boolean(held) || Boolean(overUsage),
  };
}

const usageRefreshAt = new Map<string, number>();

interface CloudProviderInfo {
  type: CloudProviderType;
  displayName: string;
  capabilities?: { model?: boolean; runtimeAdapter?: boolean };
  connected: boolean;
  needsReconnect?: boolean;
  /**
   * Which agent vendors are connected behind this provider.
   *
   * Only Talyn Fleet has more than one — it runs the workspace's own Claude
   * subscription or its own Codex subscription, and `connected` alone cannot
   * say which. The per-task picker needs to know: offering "Talyn Fleet · Codex"
   * to a workspace that never connected Codex produces a task that is refused at
   * dispatch, which is a worse answer than not offering it.
   *
   * Presence only, never values.
   */
  connectedAgents?: FleetAgent[];
  /**
   * Agents whose stored sign-in was REJECTED and cannot be refreshed — the user
   * has to reconnect. Still listed in `connectedAgents`, deliberately: the card
   * has to render the agent to offer "Reconnect", and hiding it would read as
   * "you never set this up".
   */
  reauthAgents?: FleetAgent[];
  reauthAccounts?: { id: string; label: string; agent: FleetAgent }[];
}

/**
 * The fleet account list, which waits on the Anthropic and OpenAI usage APIs,
 * and the ChatGPT device sign-in, which waits on OpenAI. Mounted BEFORE ownerScope: Settings polls it every 60 s while the fleet card
 * shows, and the usage goes stale after 60 s, so almost every poll waits on a
 * vendor. `requireWorkspaceAccess` checks the owner itself, and every row read
 * below is keyed by the workspace it proved.
 */
export function cloudProviderReadRoutes(): Router {
  const router = Router();

  router.get('/selfhosted/accounts', async (req, res) => {
    const workspaceId = req.query.workspaceId as string | undefined;
    if (!workspaceId) return res.status(400).json({ success: false, error: 'workspaceId is required' });
    try { await requireWorkspaceAccess(req, workspaceId); }
    catch (err) { return handleAccessError(err, res); }
    if (!(await workspaceMayUseFleet(workspaceId))) {
      return res.status(403).json({ success: false, error: fleetRefusalReason() });
    }
    const [row] = await getDbClient().select({ threshold: sql<number | null>`(${workspacesTable.settings} ->> 'fleetSwitchAtPercent')::int` })
      .from(workspacesTable).where(eq(workspacesTable.id, workspaceId)).limit(1);
    const threshold = row?.threshold ?? DEFAULT_FLEET_SWITCH_AT_PERCENT;
    const googleEnabled = (await workspaceHasFeature('antigravity', workspaceId)).enabled;
    const accounts = (await listFleetAccounts(workspaceId)).filter((account) => account.agent !== 'antigravity' || googleEnabled);
    const refreshed = await Promise.all(accounts.map(async (account) => {
      // Not waited for. `GET /models` reads the list when it offers a gated model.
      void refreshFleetAccountModels(account);
      return { ...account, usage: await refreshFleetAccountUsage(account).catch(() => account.usage) };
    }));
    const views = refreshed.map((account) => toFleetAccountView(account, threshold));
    const active: FleetAccountsResponse['active'] = { claude: null, codex: null, antigravity: null };
    for (const account of views) {
      if (!account.over && !active[account.agent]) active[account.agent] = account.id;
    }
    const claudePending = await pendingClaudeSignInView(workspaceId);
    const codexDevicePending = await codexDevicePendingView(workspaceId);
    res.json({ success: true, data: { accounts: views, switchAtPercent: threshold, active, claudePending, codexDevicePending } satisfies FleetAccountsResponse });
  });

  // The ChatGPT device sign-in. Here, before ownerScope, because start and poll
  // wait on OpenAI (up to 15 s) and a poll runs every few seconds per open tab.
  // An owner-scoped transaction would pin a pooled connection for each wait,
  // and the poll's claim would hold the integration row lock through the token
  // exchange and the save. Without the scope every query commits on its own.
  // Each handler checks the workspace and the fleet gate itself.
  /**
   * Start a ChatGPT device-code sign-in. The answer carries the code the user
   * types on auth.openai.com, never OpenAI's device id.
   */
  router.post('/selfhosted/codex/device/start', async (req, res) => {
    const { workspaceId, accountId, label, newAccount, restart } = req.body as { workspaceId?: string; accountId?: string; label?: string; newAccount?: boolean; restart?: boolean };
    if (typeof workspaceId !== 'string' || !workspaceId) {
      return res.status(400).json({ success: false, error: 'workspaceId is required' });
    }
    try {
      await requireWorkspaceAccess(req, workspaceId);
    } catch (err) {
      return handleAccessError(err, res);
    }
    if (!(await workspaceMayUseFleet(workspaceId))) {
      return res.status(403).json({ success: false, error: fleetRefusalReason() });
    }
    if ((accountId !== undefined && typeof accountId !== 'string') || (label !== undefined && typeof label !== 'string') ||
        (newAccount !== undefined && typeof newAccount !== 'boolean') || (restart !== undefined && typeof restart !== 'boolean') ||
        (newAccount === true && accountId !== undefined)) {
      return res.status(400).json({ success: false, error: 'Invalid Codex account target' });
    }
    const adding = !accountId && (newAccount === true || Boolean(label?.trim()));
    if (accountId) {
      const target = await getFleetAccount(accountId);
      if (!target || target.workspaceId !== workspaceId || target.agent !== 'codex' || target.kind !== 'codex_oauth') {
        return res.status(404).json({ success: false, code: 'account_not_found', error: 'Account not found' });
      }
    } else if (adding && !(await mayAddAccount(workspaceId, 'codex'))) {
      return res.status(403).json({ success: false, code: 'multi_account_disabled', error: 'Multiple accounts are disabled' });
    }
    try {
      const started = await startCodexDeviceAuth(
        workspaceId,
        { ...(accountId ? { accountId } : {}), ...(adding ? { newAccount: true } : {}), ...(label?.trim() ? { label: label.trim() } : {}) },
        { restart: restart === true },
      );
      res.json({ success: true, data: started });
    } catch (err) {
      if (err instanceof CodexDeviceAuthError) {
        return res.status(err.code === 'codex_device_auth_disabled' ? 409 : 502).json({ success: false, code: err.code, error: err.message });
      }
      return res.status(502).json({ success: false, code: 'codex_device_auth_failed', error: 'Could not reach OpenAI to start the sign-in. Try again.' });
    }
  });

  /** One upstream poll per request. The client polls at the interval start gave it. */
  router.post('/selfhosted/codex/device/poll', async (req, res) => {
    const { workspaceId, pollId } = req.body as { workspaceId?: string; pollId?: string };
    if (typeof workspaceId !== 'string' || !workspaceId || typeof pollId !== 'string' || !pollId) {
      return res.status(400).json({ success: false, error: 'workspaceId and pollId are required' });
    }
    try {
      await requireWorkspaceAccess(req, workspaceId);
    } catch (err) {
      return handleAccessError(err, res);
    }
    if (!(await workspaceMayUseFleet(workspaceId))) {
      return res.status(403).json({ success: false, error: fleetRefusalReason() });
    }
    const { result, connected } = await pollCodexDeviceAuth(workspaceId, pollId, { mayAddAccount: () => mayAddAccount(workspaceId, 'codex') });
    if (connected) {
      await ensureCloudEnvironment(assertUser(req).id, 'selfhosted');
      notifyProviderConnected({
        workspaceId,
        type: 'selfhosted',
        agent: 'codex',
        detail: 'Codex signed in with a ChatGPT subscription.',
      });
      captureAgentConnected(workspaceId, { agent: 'codex', kind: 'codex_oauth', method: 'codex_device', reconnect: connected.reconnect });
    }
    res.json({ success: true, data: result });
  });

  /** The user stopped the device sign-in. Only the sign-in named by `pollId` is cleared. */
  router.post('/selfhosted/codex/device/cancel', async (req, res) => {
    const { workspaceId, pollId } = req.body as { workspaceId?: string; pollId?: string };
    if (typeof workspaceId !== 'string' || !workspaceId || typeof pollId !== 'string' || !pollId) {
      return res.status(400).json({ success: false, error: 'workspaceId and pollId are required' });
    }
    try {
      await requireWorkspaceAccess(req, workspaceId);
    } catch (err) {
      return handleAccessError(err, res);
    }
    const cleared = await cancelCodexDeviceAuth(workspaceId, pollId);
    res.json({ success: true, data: { cleared } });
  });


  return router;
}

/**
 * Generic, provider-agnostic surface for cloud task providers. Lists the
 * registered providers + their per-workspace connection status, and proxies
 * credential CRUD to each provider's own methods. Adding a provider needs
 * no change here — it registers in index.ts and shows up automatically.
 */
export function cloudProviderRoutes(): Router {
  const router = Router();

  router.post('/selfhosted/accounts', async (req, res) => {
    const { workspaceId, agent, kind, key, label } = req.body as {
      workspaceId?: string; agent?: FleetAgent; kind?: 'anthropic_key' | 'openai_key' | 'gemini_key'; key?: string; label?: string;
    };
    if (!workspaceId || (agent !== 'claude' && agent !== 'codex' && agent !== 'antigravity') ||
        (kind !== 'anthropic_key' && kind !== 'openai_key' && kind !== 'gemini_key') ||
        (agent === 'antigravity' ? kind !== 'gemini_key' : agent === 'claude' ? kind !== 'anthropic_key' : kind !== 'openai_key') ||
        typeof key !== 'string' || (label !== undefined && typeof label !== 'string')) {
      return res.status(400).json({ success: false, error: 'Invalid account' });
    }
    try { await requireWorkspaceAccess(req, workspaceId); }
    catch (err) { return handleAccessError(err, res); }
    if (!(await workspaceMayUseFleet(workspaceId))) {
      return res.status(403).json({ success: false, error: fleetRefusalReason() });
    }
    if (agent === 'antigravity' && !(await workspaceHasFeature('antigravity', workspaceId)).enabled) {
      return res.status(403).json({ success: false, error: 'Antigravity is not enabled for this workspace.' });
    }
    const keyError = fleetApiKeyError(kind, key);
    if (keyError) return res.status(400).json({ success: false, error: keyError });
    if (!(await mayAddAccount(workspaceId, agent))) {
      return res.status(403).json({ success: false, code: 'multi_account_disabled', error: 'Multiple accounts are disabled' });
    }
    const account = await addFleetAccount(workspaceId, { kind, credential: { keyEnc: encryptString(key) }, label });
    await ensureCloudEnvironment(assertUser(req).id, 'selfhosted');
    captureAgentConnected(workspaceId, { agent, kind, method: 'api_key' });
    res.status(201).json({ success: true, data: toFleetAccountView(account, DEFAULT_FLEET_SWITCH_AT_PERCENT) });
  });

  router.put('/selfhosted/accounts/order', async (req, res) => {
    const { workspaceId, agent, ids } = req.body as { workspaceId?: string; agent?: FleetAgent; ids?: string[] };
    if (!workspaceId || (agent !== 'claude' && agent !== 'codex' && agent !== 'antigravity') || !Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
      return res.status(400).json({ success: false, error: 'Invalid account order' });
    }
    try { await requireWorkspaceAccess(req, workspaceId); }
    catch (err) { return handleAccessError(err, res); }
    if (!(await workspaceMayUseFleet(workspaceId))) return res.status(403).json({ success: false, error: fleetRefusalReason() });
    try {
      const ordered = await reorderFleetAccounts(workspaceId, agent, ids);
      res.json({ success: true, data: ordered.map((account) => toFleetAccountView(account, DEFAULT_FLEET_SWITCH_AT_PERCENT)) });
    } catch (err) {
      if (err instanceof FleetAccountError) return res.status(400).json({ success: false, error: err.message });
      throw err;
    }
  });

  router.patch('/selfhosted/accounts/:id', async (req, res) => {
    const account = await accountForCaller(req, res);
    if (!account) return;
    if (!(await workspaceMayUseFleet(account.workspaceId))) return res.status(403).json({ success: false, error: fleetRefusalReason() });
    const { label } = req.body as { label?: string };
    if (typeof label !== 'string') return res.status(400).json({ success: false, error: 'label is required' });
    try {
      await updateFleetAccountLabel(account.workspaceId, account.id, label);
      res.json({ success: true });
    } catch (err) {
      if (err instanceof FleetAccountError) return res.status(400).json({ success: false, error: err.message });
      throw err;
    }
  });

  router.delete('/selfhosted/accounts/:id', async (req, res) => {
    const account = await accountForCaller(req, res);
    if (!account) return;
    if (!(await workspaceMayUseFleet(account.workspaceId))) return res.status(403).json({ success: false, error: fleetRefusalReason() });
    await removeFleetAccount(account.workspaceId, account.id);
    res.json({ success: true });
  });

  router.post('/selfhosted/accounts/:id/usage/refresh', async (req, res) => {
    const account = await accountForCaller(req, res);
    if (!account) return;
    if (!(await workspaceMayUseFleet(account.workspaceId))) return res.status(403).json({ success: false, error: fleetRefusalReason() });
    if (account.agent === 'antigravity' && !(await workspaceHasFeature('antigravity', account.workspaceId)).enabled) {
      return res.status(403).json({ success: false, error: 'Antigravity is not enabled for this workspace.' });
    }
    const now = Date.now();
    if (now - (usageRefreshAt.get(account.id) ?? 0) < 30_000) {
      return res.status(429).json({ success: false, error: 'Try again in 30 seconds' });
    }
    usageRefreshAt.set(account.id, now);
    const usage = await refreshFleetAccountUsage(account, 60_000, true);
    res.json({ success: true, data: usage });
  });

  // List providers + connected status for a workspace.
  router.get('/', async (req, res) => {
    const workspaceId = req.query.workspaceId as string | undefined;
    if (!workspaceId) {
      return res.status(400).json({ success: false, error: 'workspaceId is required' });
    }
    try {
      await requireWorkspaceAccess(req, workspaceId);
    } catch (err) {
      return handleAccessError(err, res);
    }
    // Hiding a provider this workspace may not use is COSMETIC — it keeps the
    // settings screen honest, and nothing more. The gate that matters is at
    // dispatch and at credential-write below, because a filtered list is not a
    // permission check: the CLI, the MCP server and curl never render it.
    const mayUseFleet = await workspaceMayUseFleet(workspaceId);
    const googleEnabled = (await workspaceHasFeature('antigravity', workspaceId)).enabled;
    // Retired PostHog Code is listed only for a workspace that still has it.
    const hidePostHogCode = await refusesNewPostHogCodeConnection(assertUser(req), workspaceId);
    // Sorted by Talyn's own preference, NOT by the order the providers happened
    // to register at boot. This list is what the Settings cards, the "Default
    // for new tasks" menu and the per-task agent picker all render from, so
    // boot order was quietly deciding what the app recommends — and it
    // recommended PostHog Code while the resolver picked the fleet.
    const providers: CloudProviderInfo[] = await Promise.all(
      listCloudProviders()
        .filter((p) => p.type !== 'selfhosted' || mayUseFleet)
        .filter((p) => p.type !== 'posthog_code' || !hidePostHogCode)
        .sort((a, b) => cloudProviderRank(a.type) - cloudProviderRank(b.type))
        .map(async (p) => {
          const posthogCredentials = p.type === 'posthog_code'
            ? await getPostHogCodeCredentials(workspaceId)
            : null;
          const fleetStatus = p.type === 'selfhosted' ? await fleetAgentStatus(workspaceId) : null;
          if (fleetStatus && !googleEnabled) {
            fleetStatus.connectedAgents = fleetStatus.connectedAgents.filter((agent) => agent !== 'antigravity');
            fleetStatus.reauthAgents = fleetStatus.reauthAgents.filter((agent) => agent !== 'antigravity');
            fleetStatus.reauthAccounts = fleetStatus.reauthAccounts?.filter((account) => account.agent !== 'antigravity');
          }
          return {
            type: p.type,
            displayName: p.displayName,
            capabilities: p.capabilities,
            connected: p.type === 'posthog_code'
              ? Boolean(posthogCredentials)
              : fleetStatus ? fleetStatus.connectedAgents.length > 0 : await p.hasCredentials(workspaceId),
            ...(p.type === 'posthog_code'
              ? { needsReconnect: posthogCredentials?.reauthRequired ?? false }
              : {}),
            ...(fleetStatus ?? {}),
          };
        }),
    );
    res.json({ success: true, data: providers } as ApiResponse<CloudProviderInfo[]>);
  });

  // Validate + store credentials, then auto-provision the env marker.
  router.put('/:type/config', async (req, res) => {
    const provider = getCloudProvider(req.params.type);
    if (!provider) {
      return res.status(404).json({ success: false, error: 'Unknown cloud provider' });
    }
    const { workspaceId } = req.body as { workspaceId?: string };
    if (!workspaceId) {
      return res.status(400).json({ success: false, error: 'workspaceId is required' });
    }
    try {
      await requireWorkspaceAccess(req, workspaceId);
    } catch (err) {
      return handleAccessError(err, res);
    }

    // Refuse before any credential is validated or stored. A workspace that
    // cannot dispatch to the fleet has no business holding a fleet token: it
    // would sit encrypted in the integrations row forever, and the first thing
    // anyone would try after being told "not allowed" is to configure it again.
    if (provider.type === 'selfhosted' && !(await workspaceMayUseFleet(workspaceId))) {
      return res.status(403).json({ success: false, error: fleetRefusalReason() });
    }
    if (
      provider.type === 'posthog_code' &&
      (await refusesNewPostHogCodeConnection(assertUser(req), workspaceId))
    ) {
      return sendPostHogCodeRetired(res);
    }

    let providerBody = req.body;
    if (provider.type === 'selfhosted') {
      // `codexAccountId` is the ChatGPT account id inside the credential; the
      // fleet account to reconnect is `codexFleetAccountId`. The provider writes
      // straight to that row, so it is checked against the workspace here, always.
      const body = req.body as { claudeToken?: string; codexAccessToken?: string; openaiKey?: string; codexFleetAccountId?: unknown; codexLabel?: string; codexNewAccount?: unknown };
      if ((body.codexFleetAccountId !== undefined && typeof body.codexFleetAccountId !== 'string') ||
          (body.codexLabel !== undefined && (typeof body.codexLabel !== 'string' || !body.codexLabel.trim())) ||
          (body.codexNewAccount !== undefined && typeof body.codexNewAccount !== 'boolean') ||
          (body.codexNewAccount === true && body.codexFleetAccountId !== undefined)) {
        return res.status(400).json({ success: false, error: 'Invalid Codex account target' });
      }
      if (typeof body.codexFleetAccountId === 'string') {
        const target = await getFleetAccount(body.codexFleetAccountId);
        if (!body.codexAccessToken || !target || target.workspaceId !== workspaceId || target.agent !== 'codex' || target.kind !== 'codex_oauth') {
          return res.status(404).json({ success: false, error: 'Account not found' });
        }
        providerBody = { ...body, codexFleetAccountId: target.id };
      }
      if (body.codexAccessToken && (body.codexLabel || body.codexNewAccount === true) && !(providerBody as { codexFleetAccountId?: string }).codexFleetAccountId &&
          !(await mayAddAccount(workspaceId, 'codex'))) {
        return res.status(403).json({ success: false, code: 'multi_account_disabled', error: 'Multiple accounts are disabled' });
      }
      // The old single-credential body is NOT gated by the multi-account flag.
      // It upserts by kind, so it can never make more than one sign-in and one
      // pasted key per agent, which is what every workspace could hold before.
    }
    const result = await provider.validateCredentials(workspaceId, providerBody);
    if (!result.ok) {
      return res.status(400).json({ success: false, error: result.error });
    }
    await ensureCloudEnvironment(assertUser(req).id, provider.type);
    // This route is the Settings card's save button, so it is also how a
    // credential is REMOVED — a clear still validates, still provisions the
    // marker, and still returns connected:true. Announcing a disconnect as a
    // setup is the one wrong thing this hook could do, so a credential has to
    // have actually arrived before it counts as one.
    const body = req.body as {
      claudeToken?: string;
      codexAccessToken?: string;
      openaiKey?: string;
      clearClaude?: boolean;
      clearCodex?: boolean;
    };
    // Which agent arrived decides what the notification says, so it is read off
    // the credential that was actually supplied rather than off the provider.
    // The fleet is one provider running two vendors on the workspace's own
    // subscription, and "Talyn Fleet connected" left out the first thing anyone
    // asks of a fleet signup. A save carrying both announces both — they are
    // two separate facts, and the dedupe key is per agent.
    const agents: Array<{ agent: FleetAgent; detail: string }> = [];
    if (body.claudeToken) {
      agents.push({ agent: 'claude', detail: 'Claude connected with an Anthropic API key.' });
    }
    if (body.codexAccessToken) {
      agents.push({ agent: 'codex', detail: 'Codex signed in with a ChatGPT subscription.' });
    } else if (body.openaiKey) {
      // Not a subscription — a metered platform key, which is a different thing
      // to be told about even though it runs the same agent.
      agents.push({ agent: 'codex', detail: 'Codex connected with an OpenAI API key.' });
    }
    // No provider-type branch needed: the three fields above are the fleet's
    // own, so `agents` is empty for anything else — and everything else
    // announces itself from its own connect route (PostHog Code in
    // routes/posthog.ts), which is also why an empty list stays silent here.
    if (!body.clearClaude && !body.clearCodex) {
      for (const { agent, detail } of agents) {
        notifyProviderConnected({ workspaceId, type: provider.type, agent, detail });
      }
      if (body.claudeToken) {
        const subscription = body.claudeToken.trim().startsWith('sk-ant-oat');
        captureAgentConnected(workspaceId, { agent: 'claude', kind: subscription ? 'claude_oauth' : 'anthropic_key', method: 'api_key' });
      }
      if (body.codexAccessToken) {
        const codexBody = req.body as { codexFleetAccountId?: string };
        captureAgentConnected(workspaceId, { agent: 'codex', kind: 'codex_oauth', method: 'auth_json', reconnect: Boolean(codexBody.codexFleetAccountId) });
      } else if (body.openaiKey) {
        captureAgentConnected(workspaceId, { agent: 'codex', kind: 'openai_key', method: 'api_key' });
      }
    }
    res.json({ success: true, data: { connected: true, ...(result.accountId ? { accountId: result.accountId } : {}) } });
  });

  /**
   * Start a Claude sign-in: mint PKCE, park the verifier, hand back the URL.
   *
   * Its own pair of routes rather than the generic `/:type/config`, because the
   * flow is two requests with a browser trip between them and the second one
   * carries a code rather than a credential.
   *
   * The same two routes serve the desktop and the web. Anthropic's client
   * redirects to a page Anthropic hosts, so — unlike Codex, whose loopback
   * redirect forces its authorize leg into the desktop main process — there is
   * nothing here that a browser cannot do.
   */
  for (const action of ['start', 'complete', 'cancel', 'status'] as const) {
    router[action === 'status' ? 'get' : 'post'](`/selfhosted/antigravity/${action}`, async (req, res) => {
      const { workspaceId, accountId, loginId, code } = action === 'status' ? req.query : req.body;
      if (typeof workspaceId !== 'string' || (accountId !== undefined && typeof accountId !== 'string') ||
          (action !== 'start' && typeof loginId !== 'string') || (action === 'complete' && typeof code !== 'string')) {
        return res.status(400).json({ success: false, error: 'Invalid sign-in request.' });
      }
      try { await requireWorkspaceAccess(req, workspaceId); }
      catch (error) { return handleAccessError(error, res); }
      if (!(await workspaceMayUseFleet(workspaceId))) return res.status(403).json({ success: false, error: fleetRefusalReason() });
      if (!(await workspaceHasFeature('antigravity', workspaceId)).enabled) {
        return res.status(403).json({ success: false, error: 'Antigravity is not enabled for this workspace.' });
      }
      try {
        if (action === 'status') {
          return res.json({ success: true, data: await getAntigravityLoginStatus(workspaceId, loginId) });
        }
        if (action === 'cancel') {
          await cancelAntigravityLogin(workspaceId, loginId);
          return res.json({ success: true });
        }
        if (action === 'start') {
          if (!accountId && !(await mayAddAccount(workspaceId, 'antigravity'))) {
            return res.status(403).json({ success: false, error: 'Multiple accounts are disabled.' });
          }
          return res.json({ success: true, data: await startAntigravityLogin(workspaceId, accountId) });
        }
        const userId = assertUser(req).id;
        const result = await completeAntigravityLogin(workspaceId, loginId, code, () => ensureCloudEnvironment(userId, 'selfhosted'));
        captureAgentConnected(workspaceId, { agent: 'antigravity', kind: 'antigravity_login', method: 'oauth', reconnect: Boolean(accountId) });
        return res.json({ success: true, data: result });
      } catch (error) {
        return res.status(error instanceof WorkbenchError ? error.status : 400).json({ success: false,
          error: error instanceof Error ? error.message : 'Sign-in failed.' });
      }
    });
  }

  router.post('/selfhosted/claude/authorize', async (req, res) => {
    const { workspaceId, accountId, label, newAccount, restart } = req.body as { workspaceId?: string; accountId?: string; label?: string; newAccount?: boolean; restart?: boolean };
    if (!workspaceId) {
      return res.status(400).json({ success: false, error: 'workspaceId is required' });
    }
    try {
      await requireWorkspaceAccess(req, workspaceId);
    } catch (err) {
      return handleAccessError(err, res);
    }
    if (!(await workspaceMayUseFleet(workspaceId))) {
      return res.status(403).json({ success: false, error: fleetRefusalReason() });
    }
    if ((accountId !== undefined && typeof accountId !== 'string') || (label !== undefined && typeof label !== 'string') ||
        (newAccount !== undefined && typeof newAccount !== 'boolean') || (restart !== undefined && typeof restart !== 'boolean')) {
      return res.status(400).json({ success: false, error: 'Invalid account target' });
    }
    // A label (older clients) or `newAccount` adds an account. Without a label
    // the server names it, and the user can rename it after the sign-in.
    const adding = label !== undefined || newAccount === true;
    if (accountId && adding) return res.status(400).json({ success: false, error: 'Choose an account or a new label' });
    if (accountId) {
      const target = await getFleetAccount(accountId);
      if (!target || target.workspaceId !== workspaceId || target.kind !== 'claude_oauth') {
        return res.status(404).json({ success: false, error: 'Account not found' });
      }
    }
    if (adding) {
      if (label !== undefined && !label.trim()) return res.status(400).json({ success: false, error: 'label is required' });
      if (!(await mayAddAccount(workspaceId, 'claude'))) {
        return res.status(403).json({ success: false, code: 'multi_account_disabled', error: 'Multiple accounts are disabled' });
      }
    }

    const expiresAt = new Date(Date.now() + PENDING_AUTH_TTL_MS).toISOString();
    const trimmedLabel = label?.trim() || undefined;
    // A second press of "Sign in" for the same target hands back the live
    // sign-in rather than replacing it. Replacing it made the code from the
    // first tab fail as "a different sign-in". `restart` asks for a fresh one.
    const live = restart ? null : await livePendingClaudeAuth(workspaceId);
    if (live?.signInId && live.accountId === accountId && Boolean(live.newAccount || live.label) === adding && live.label === trimmedLabel &&
        await extendPendingClaudeAuth(workspaceId, live.state, expiresAt)) {
      // The user is still active, so the clock starts again.
      return res.json({ success: true, data: { url: pendingAuthorizeUrl(live), expiresAt, reused: true, signInId: live.signInId } });
    }

    const { verifier, challenge } = createPkcePair();
    const state = randomState();
    const signInId = randomState();
    // The verifier never leaves the server: the pasted code is worthless
    // without it, which is the whole point of PKCE.
    await patchSelfHostedConfig(workspaceId, {
      claudePendingAuth: {
        state,
        signInId,
        codeVerifierEnc: encryptString(verifier),
        expiresAt,
        ...(accountId ? { accountId } : {}),
        ...(adding ? { newAccount: true } : {}),
        ...(trimmedLabel ? { label: trimmedLabel } : {}),
      },
    } as Parameters<typeof patchSelfHostedConfig>[1]);

    res.json({
      success: true,
      data: { url: buildAuthorizeUrl({ codeChallenge: challenge, state }), expiresAt, reused: false, signInId },
    });
  });

  /**
   * The authorize URL of the live sign-in, built again from the stored verifier.
   * It lets "Open the sign-in page again" work after a reload, and it mints
   * nothing, so a code from a tab that is already open still works.
   */
  router.get('/selfhosted/claude/pending', async (req, res) => {
    const workspaceId = req.query.workspaceId;
    if (typeof workspaceId !== 'string' || !workspaceId) {
      return res.status(400).json({ success: false, error: 'workspaceId is required' });
    }
    try {
      await requireWorkspaceAccess(req, workspaceId);
    } catch (err) {
      return handleAccessError(err, res);
    }
    if (!(await workspaceMayUseFleet(workspaceId))) {
      return res.status(403).json({ success: false, error: fleetRefusalReason() });
    }
    const pending = await livePendingClaudeAuth(workspaceId);
    if (!pending) {
      return res.status(404).json({ success: false, code: 'signin_not_found', error: 'There is no Claude sign-in in progress. Start it again.' });
    }
    res.json({
      success: true,
      data: {
        url: pendingAuthorizeUrl(pending),
        expiresAt: pending.expiresAt,
        ...(pending.signInId ? { signInId: pending.signInId } : {}),
        ...(pending.accountId ? { accountId: pending.accountId } : {}),
        ...(pending.newAccount || pending.label ? { newAccount: true } : {}),
      },
    });
  });

  /**
   * The user stopped the sign-in. Clearing it keeps a reload from bringing the
   * code step back. Only the sign-in named by `signInId` is cleared, so a stale
   * tab cannot cancel a newer sign-in.
   */
  router.post('/selfhosted/claude/cancel', async (req, res) => {
    const { workspaceId, signInId } = req.body as { workspaceId?: string; signInId?: string };
    if (typeof workspaceId !== 'string' || !workspaceId || typeof signInId !== 'string' || !signInId) {
      return res.status(400).json({ success: false, error: 'workspaceId and signInId are required' });
    }
    try {
      await requireWorkspaceAccess(req, workspaceId);
    } catch (err) {
      return handleAccessError(err, res);
    }
    const rows = await getDbClient()
      .update(integrationsTable)
      .set({ config: sql`${integrationsTable.config} - 'claudePendingAuth'::text`, updatedAt: new Date() })
      .where(and(eq(integrationsTable.workspaceId, workspaceId), eq(integrationsTable.type, 'selfhosted'),
        sql`${integrationsTable.config} -> 'claudePendingAuth' ->> 'signInId' = ${signInId}`))
      .returning({ id: integrationsTable.id });
    res.json({ success: true, data: { cleared: rows.length > 0 } });
  });

  /** Finish it: exchange the pasted code, store the pair, clear the pending row. */
  router.post('/selfhosted/claude/complete', async (req, res) => {
    const { workspaceId, code, accountId, label, newAccount } = req.body as { workspaceId?: string; code?: string; accountId?: string; label?: string; newAccount?: boolean };
    if (!workspaceId || !code?.trim()) {
      return res.status(400).json({ success: false, code: 'missing_input', error: 'workspaceId and code are required' });
    }
    try {
      await requireWorkspaceAccess(req, workspaceId);
    } catch (err) {
      return handleAccessError(err, res);
    }
    const fail = (status: number, failureCode: string, error: string) => {
      captureWorkspaceEvent(workspaceId, 'claude_signin_completed', { agent: 'claude', outcome: 'failed', code: failureCode });
      return res.status(status).json({ success: false, code: failureCode, error });
    };

    const pending = (await readSelfHostedConfig(workspaceId))?.claudePendingAuth as
      | ({ state: string; codeVerifierEnc: Parameters<typeof decryptString>[0]; expiresAt: string; accountId?: string; label?: string; newAccount?: boolean })
      | undefined;
    if (!pending) {
      return fail(400, 'signin_not_found', 'Start the Claude sign-in again — this one was not found.');
    }
    if ((accountId !== undefined && typeof accountId !== 'string') || (label !== undefined && typeof label !== 'string') ||
        (newAccount !== undefined && typeof newAccount !== 'boolean')) {
      return fail(400, 'signin_account_mismatch', 'Invalid account target');
    }
    // A row written before `newAccount` existed says "add" with its label alone.
    const pendingAdds = Boolean(pending.newAccount || pending.label);
    if (Date.parse(pending.expiresAt) <= Date.now()) {
      await patchSelfHostedConfig(workspaceId, { claudePendingAuth: undefined });
      return fail(400, 'signin_expired', 'That sign-in expired. Start it again.');
    }
    if ((accountId && accountId !== pending.accountId) || (label && label !== pending.label) || (newAccount && !pendingAdds)) {
      return fail(400, 'signin_account_mismatch', 'This sign-in targets a different account');
    }
    if (pending.accountId) {
      const target = await getFleetAccount(pending.accountId);
      if (!target || target.workspaceId !== workspaceId || target.kind !== 'claude_oauth') {
        return fail(404, 'account_not_found', 'Account not found');
      }
    }
    if (pendingAdds && !(await mayAddAccount(workspaceId, 'claude'))) {
      return fail(403, 'multi_account_disabled', 'Multiple accounts are disabled');
    }

    const { code: authCode, state } = splitPastedCode(code);
    if (!authCode) {
      return fail(400, 'invalid_code', 'That is not a code from Anthropic. Copy the code the Claude page shows, then paste it here.');
    }
    // The state Anthropic echoes back must be the one we minted. A mismatch
    // means the code came from a different sign-in — most likely an older tab.
    if (state && state !== pending.state) {
      return fail(400, 'signin_state_mismatch', 'That code is from a different sign-in. Start again and use the newest one.');
    }

    try {
      const credential = await exchangeCode({
        code: authCode,
        codeVerifier: decryptString(pending.codeVerifierEnc),
        ...(state ? { state } : {}),
      });
      let connectedAccountId: string | undefined;
      if (pending.accountId) {
        await updateFleetAccountCredential(pending.accountId, credential);
        await clearExhaustedAccount(pending.accountId);
        await patchSelfHostedConfig(workspaceId, { claudePendingAuth: undefined });
        connectedAccountId = pending.accountId;
      } else if (pendingAdds) {
        const added = await addFleetAccount(workspaceId, { kind: 'claude_oauth', credential, label: pending.label });
        await patchSelfHostedConfig(workspaceId, { claudePendingAuth: undefined });
        connectedAccountId = added.id;
      } else {
        await patchSelfHostedConfig(workspaceId, { claudeOAuth: credential, claudePendingAuth: undefined });
        await clearExhaustedAgent(workspaceId, 'claude');
      }
      // A fresh sign-in is the one moment we can infer a topped-up quota. The
      // vendor never tells us somebody bought more usage, and the hold would
      // otherwise keep work off the agent they just came back to reconnect.
      // Cheap to be wrong: if it is still spent, the next run re-arms the hold.
      await ensureCloudEnvironment(assertUser(req).id, 'selfhosted');
      notifyProviderConnected({
        workspaceId,
        type: 'selfhosted',
        agent: 'claude',
        detail: 'Claude signed in with a Claude Pro/Max subscription.',
      });
      captureWorkspaceEvent(workspaceId, 'claude_signin_completed', { agent: 'claude', outcome: 'connected' });
      captureAgentConnected(workspaceId, { agent: 'claude', kind: 'claude_oauth', method: 'oauth', reconnect: Boolean(pending.accountId) });
      res.json({ success: true, data: { connected: true, ...(connectedAccountId ? { accountId: connectedAccountId } : {}) } });
    } catch (err) {
      // The pending sign-in is KEPT, and the reasoning that cleared it was a
      // confusion between two different things. The code is single-use; the
      // pending row is the PKCE verifier and the state, and neither is spent by
      // a failed exchange. Dropping it meant the real reason was shown exactly
      // once and every retry after that answered "this one was not found" — an
      // error that blames the user for not starting a flow they did start, and
      // sends them to do the one thing that cannot help.
      //
      // Keeping it is at worst neutral and usually better: the authorize URL is
      // still valid, so going back for a fresh code works, and starting over
      // overwrites the row anyway. The TTL is what ends it.
      const failureCode =
        err instanceof ClaudeReauthRequiredError ? 'grant_rejected'
        : err instanceof ClaudeOAuthError && err.kind === 'scope_refused' ? 'scope_refused'
        : 'token_exchange_failed';
      return fail(400, failureCode, err instanceof Error ? err.message : 'Could not complete the Claude sign-in.');
    }
  });

  router.post('/:type/test', async (req, res) => {
    const provider = getCloudProvider(req.params.type);
    if (!provider) {
      return res.status(404).json({ success: false, error: 'Unknown cloud provider' });
    }
    const { workspaceId } = req.body as { workspaceId?: string };
    if (!workspaceId) {
      return res.status(400).json({ success: false, error: 'workspaceId is required' });
    }
    try {
      await requireWorkspaceAccess(req, workspaceId);
    } catch (err) {
      return handleAccessError(err, res);
    }
    const data = provider.testConnection
      ? await provider.testConnection(workspaceId)
      : { connected: await provider.hasCredentials(workspaceId) };
    res.json({ success: true, data });
  });

  router.delete('/:type/config', async (req, res) => {
    const provider = getCloudProvider(req.params.type);
    if (!provider) {
      return res.status(404).json({ success: false, error: 'Unknown cloud provider' });
    }
    const workspaceId = req.query.workspaceId as string | undefined;
    if (!workspaceId) {
      return res.status(400).json({ success: false, error: 'workspaceId is required' });
    }
    try {
      await requireWorkspaceAccess(req, workspaceId);
    } catch (err) {
      return handleAccessError(err, res);
    }
    await provider.removeCredentials(workspaceId);
    res.json({ success: true } as ApiResponse<void>);
  });

  return router;
}
