import { randomBytes } from 'crypto';
import { v4 as uuid } from 'uuid';
import { and, eq, sql } from 'drizzle-orm';
import type { CodexDevicePollResult, CodexDeviceSignIn } from '@talyn/shared';
import { getDbClient } from '../../db/client.js';
import { integrations as integrationsTable } from '../../db/schema.js';
import { debugBus } from '../debugBus.js';
import { fetchWithTimeout, type TimedFetchResponse } from '../httpTimeout.js';
import { decryptString, encryptString } from '../tokenCrypto.js';
import { addFleetAccount, getFleetAccount, updateFleetAccountCredential, upsertPrimaryFleetAccount } from './accounts.js';
import { CODEX_CLIENT_ID, chatgptAccountIdFrom, codexCredentialFrom, postToken } from './codexOauth.js';
import { patchSelfHostedConfig, readSelfHostedConfig, type CodexDevicePending } from './credentials.js';
import { clearExhaustedAccount, clearExhaustedAgent } from './exhaustedQuota.js';

/**
 * The ChatGPT sign-in for clients that cannot run a loopback listener: web,
 * mobile, and a desktop whose listener fails.
 *
 * This is the device-code flow of OpenAI's own Codex CLI (`codex login
 * --device-auth`), with the CLI's client id, run from Talyn's servers. The
 * server asks for a user code, the user types it on auth.openai.com, and each
 * client poll makes ONE upstream poll. There is no server loop: a deploy would
 * kill it, and every push to main deploys.
 *
 * The upstream `device_auth_id` is what turns a user code into tokens, so it is
 * encrypted on the integration row and never sent to a client. Clients poll
 * with `pollId`, a random id of our own.
 */

const ISSUER = 'https://auth.openai.com';
export const CODEX_DEVICE_USERCODE_URL = `${ISSUER}/api/accounts/deviceauth/usercode`;
export const CODEX_DEVICE_TOKEN_URL = `${ISSUER}/api/accounts/deviceauth/token`;
export const CODEX_DEVICE_VERIFICATION_URL = `${ISSUER}/codex/device`;
const CODEX_DEVICE_REDIRECT_URI = `${ISSUER}/deviceauth/callback`;

/** The Codex CLI gives up after 15 minutes and tells the user the code expires then. */
export const CODEX_DEVICE_TTL_MS = 15 * 60_000;
/** The CLI's own fall-back when `interval` does not parse. */
const DEFAULT_INTERVAL_SEC = 5;
const UPSTREAM_TIMEOUT_MS = 15_000;

export type CodexDeviceErrorCode =
  | 'codex_device_auth_disabled'
  | 'codex_device_auth_failed'
  | 'account_not_found';

export class CodexDeviceAuthError extends Error {
  constructor(readonly code: CodexDeviceErrorCode, message: string) {
    super(message);
    this.name = 'CodexDeviceAuthError';
  }
}

export interface CodexDeviceTarget {
  /** Reconnect this account. */
  accountId?: string;
  /** Add a new account rather than writing the primary one. */
  newAccount?: boolean;
  label?: string;
}

async function postJson(
  url: string,
  body: Record<string, string>,
  workspaceId: string,
  okStatuses: number[] = [],
): Promise<TimedFetchResponse> {
  const startedAt = Date.now();
  let res: TimedFetchResponse;
  try {
    res = await fetchWithTimeout(
      url,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      { timeoutMs: UPSTREAM_TIMEOUT_MS, label: 'Codex device sign-in' },
    );
  } catch (error) {
    debugBus.recordHttp({ service: 'codex_oauth', method: 'POST', url, durationMs: Date.now() - startedAt, ok: false, error, workspaceId });
    throw error;
  }
  const ok = res.ok || okStatuses.includes(res.status);
  debugBus.recordHttp({
    service: 'codex_oauth',
    method: 'POST',
    url,
    status: res.status,
    durationMs: Date.now() - startedAt,
    ok,
    bytes: res.bodyText.length,
    // A failure body carries an error code, never a token.
    ...(ok ? {} : { error: new Error(`HTTP ${res.status}: ${res.bodyText.slice(0, 300)}`) }),
    workspaceId,
  });
  return res;
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Step A: ask OpenAI for a user code. A 404 means device-code login is off. */
export async function requestCodexUserCode(workspaceId: string): Promise<{ deviceAuthId: string; userCode: string; intervalSec: number }> {
  const res = await postJson(CODEX_DEVICE_USERCODE_URL, { client_id: CODEX_CLIENT_ID }, workspaceId);
  if (res.status === 404) {
    throw new CodexDeviceAuthError(
      'codex_device_auth_disabled',
      'Device code sign-in is off for this ChatGPT account. Turn on device code login in ChatGPT security settings, then try again.',
    );
  }
  const body = parseJson(res.bodyText);
  const deviceAuthId = body?.device_auth_id;
  const userCode = body?.user_code ?? body?.usercode;
  if (!res.ok || typeof deviceAuthId !== 'string' || typeof userCode !== 'string' || !deviceAuthId || !userCode) {
    throw new CodexDeviceAuthError('codex_device_auth_failed', `OpenAI did not start the sign-in (HTTP ${res.status}). Try again.`);
  }
  // `interval` is a string of seconds upstream; accept a number too.
  const interval = Number.parseInt(String(body?.interval ?? ''), 10);
  return { deviceAuthId, userCode, intervalSec: Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_INTERVAL_SEC };
}

type UpstreamPoll =
  | { kind: 'pending' }
  | { kind: 'slow_down' }
  | { kind: 'authorized'; authorizationCode: string; codeVerifier: string }
  | { kind: 'denied'; detail: string };

/** Step C: one poll. 403 and 404 mean the user has not finished yet. */
async function pollUpstream(workspaceId: string, deviceAuthId: string, userCode: string): Promise<UpstreamPoll> {
  let res: TimedFetchResponse;
  try {
    res = await postJson(CODEX_DEVICE_TOKEN_URL, { device_auth_id: deviceAuthId, user_code: userCode }, workspaceId, [403, 404]);
  } catch {
    // A timeout or a dropped connection says nothing about the sign-in. The
    // next poll asks again, and the TTL ends it.
    return { kind: 'pending' };
  }
  if (res.status === 403 || res.status === 404) return { kind: 'pending' };
  if (res.status === 429) return { kind: 'slow_down' };
  if (res.status >= 500) return { kind: 'pending' };
  const body = parseJson(res.bodyText);
  if (res.ok) {
    const authorizationCode = body?.authorization_code;
    const codeVerifier = body?.code_verifier;
    if (typeof authorizationCode === 'string' && authorizationCode && typeof codeVerifier === 'string' && codeVerifier) {
      return { kind: 'authorized', authorizationCode, codeVerifier };
    }
    return { kind: 'denied', detail: 'OpenAI answered the sign-in without a code. Try again.' };
  }
  const error = typeof body?.error === 'string' ? body.error : undefined;
  return {
    kind: 'denied',
    detail: error === 'authorization_declined'
      ? 'The sign-in was declined on ChatGPT.'
      : `OpenAI refused the sign-in (HTTP ${res.status}). Try again.`,
  };
}

function jwtPayload(token: string | undefined): Record<string, unknown> | null {
  const part = token?.split('.')[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The id token's `chatgpt_account_id`, nested under OpenAI's auth claim or at the top. */
export function idTokenAccountId(idToken: string | undefined): string | undefined {
  if (!idToken) return undefined;
  const nested = chatgptAccountIdFrom(idToken);
  if (nested) return nested;
  const top = jwtPayload(idToken)?.chatgpt_account_id;
  return typeof top === 'string' && top.trim() ? top : undefined;
}

/** Seconds until the access token's `exp`, or undefined to use the default. */
export function secondsUntilExp(accessToken: string, now = Date.now()): number | undefined {
  const exp = jwtPayload(accessToken)?.exp;
  if (typeof exp !== 'number') return undefined;
  const seconds = Math.floor(exp - now / 1000);
  return seconds > 0 ? seconds : undefined;
}

function toView(pending: CodexDevicePending): CodexDeviceSignIn {
  return {
    pollId: pending.pollId,
    userCode: pending.userCode,
    verificationUrl: CODEX_DEVICE_VERIFICATION_URL,
    intervalSec: pending.intervalSec,
    expiresAt: pending.expiresAt,
    ...(pending.accountId ? { accountId: pending.accountId } : {}),
    ...(pending.newAccount ? { newAccount: true } : {}),
  };
}

async function readPending(workspaceId: string): Promise<CodexDevicePending | undefined> {
  return (await readSelfHostedConfig(workspaceId))?.codexDevicePending;
}

/**
 * The live sign-in, for `GET /selfhosted/accounts`. Read in SQL without the
 * device id, so the secret never leaves the database on that poll.
 */
export async function codexDevicePendingView(workspaceId: string): Promise<CodexDeviceSignIn | null> {
  const [row] = await getDbClient()
    .select({ pending: sql<CodexDevicePending | null>`(${integrationsTable.config} -> 'codexDevicePending') - 'deviceAuthIdEnc'` })
    .from(integrationsTable)
    .where(and(eq(integrationsTable.workspaceId, workspaceId), eq(integrationsTable.type, 'selfhosted'), eq(integrationsTable.enabled, true)))
    .limit(1);
  const pending = row?.pending;
  if (!pending || typeof pending.pollId !== 'string' || !(Date.parse(pending.expiresAt) > Date.now())) return null;
  return toView(pending);
}

function sameTarget(pending: CodexDevicePending, target: CodexDeviceTarget): boolean {
  return pending.accountId === target.accountId
    && Boolean(pending.newAccount) === Boolean(target.newAccount)
    && pending.label === (target.label?.trim() || undefined);
}

/**
 * Step A, stored. A second start for the same target hands back the live
 * code, so a double press or a reopened sheet shows the code the user may
 * already have typed. `restart` asks for a new one.
 *
 * The write is conditional on the pending sign-in the start READ, so two
 * concurrent starts cannot both store a code: the loser hands back the
 * winner's code when it is for the same target.
 */
export async function startCodexDeviceAuth(
  workspaceId: string,
  target: CodexDeviceTarget,
  options: { restart?: boolean } = {},
): Promise<CodexDeviceSignIn & { reused: boolean }> {
  const seen = await readPending(workspaceId);
  if (!options.restart && seen && isLive(seen) && sameTarget(seen, target)) {
    return { ...toView(seen), reused: true };
  }
  const { deviceAuthId, userCode, intervalSec } = await requestCodexUserCode(workspaceId);
  const label = target.label?.trim() || undefined;
  const pending: CodexDevicePending = {
    pollId: randomBytes(16).toString('hex'),
    deviceAuthIdEnc: encryptString(deviceAuthId),
    userCode,
    intervalSec,
    expiresAt: new Date(Date.now() + CODEX_DEVICE_TTL_MS).toISOString(),
    ...(target.accountId ? { accountId: target.accountId } : {}),
    ...(target.newAccount ? { newAccount: true } : {}),
    ...(label ? { label } : {}),
  };
  await ensureIntegrationRow(workspaceId);
  if (!(await replacePending(workspaceId, seen?.pollId ?? null, pending))) {
    const winner = await readPending(workspaceId);
    if (winner && isLive(winner) && sameTarget(winner, target)) return { ...toView(winner), reused: true };
    // A start for a different target won the race. The newer request wins.
    await replacePending(workspaceId, winner?.pollId ?? null, pending);
  }
  return { ...toView(pending), reused: false };
}

function isLive(pending: CodexDevicePending): boolean {
  return Date.parse(pending.expiresAt) > Date.now();
}

const selfhostedRow = (workspaceId: string) =>
  and(eq(integrationsTable.workspaceId, workspaceId), eq(integrationsTable.type, 'selfhosted'));
const pendingPollId = sql`${integrationsTable.config} -> 'codexDevicePending' ->> 'pollId'`;

/** A new user has no fleet integration row yet. Two concurrent starts may both get here, so a conflict is fine. */
async function ensureIntegrationRow(workspaceId: string): Promise<void> {
  const now = new Date();
  await getDbClient()
    .insert(integrationsTable)
    .values({ id: uuid(), workspaceId, type: 'selfhosted', enabled: true, config: {}, createdAt: now, updatedAt: now })
    .onConflictDoNothing();
}

/** Store `next` only while the pending sign-in is still `expected` (null: none). */
async function replacePending(workspaceId: string, expected: string | null, next: CodexDevicePending): Promise<boolean> {
  const rows = await getDbClient()
    .update(integrationsTable)
    .set({
      config: sql`((CASE WHEN jsonb_typeof(${integrationsTable.config}) = 'object' THEN ${integrationsTable.config} ELSE '{}'::jsonb END) - 'codexDeviceDone'::text) || jsonb_build_object('codexDevicePending', ${JSON.stringify(next)}::jsonb)`,
      updatedAt: new Date(),
    })
    .where(and(selfhostedRow(workspaceId), sql`coalesce(${pendingPollId}, '') = ${expected ?? ''}`))
    .returning({ id: integrationsTable.id });
  return rows.length > 0;
}

/**
 * Clear the pending sign-in only while it is still the one with `pollId`. The
 * authorization code is single-use, so the poll that wins this owns the
 * exchange and a concurrent one stands down.
 */
async function claimPending(workspaceId: string, pollId: string): Promise<boolean> {
  const rows = await getDbClient()
    .update(integrationsTable)
    .set({ config: sql`${integrationsTable.config} - 'codexDevicePending'::text`, updatedAt: new Date() })
    .where(and(selfhostedRow(workspaceId), sql`${pendingPollId} = ${pollId}`))
    .returning({ id: integrationsTable.id });
  return rows.length > 0;
}

/**
 * Take the right to make one upstream poll. True only when the last upstream
 * poll for this sign-in is at least its interval ago, and the write records
 * this one, so two tabs polling together make one upstream call. Half a
 * second of slack absorbs client timer and network jitter: a client that polls
 * at exactly the interval must not be refused every other time.
 */
async function reservePoll(workspaceId: string, pollId: string, now = Date.now()): Promise<boolean> {
  const rows = await getDbClient()
    .update(integrationsTable)
    .set({
      config: sql`jsonb_set(${integrationsTable.config}, '{codexDevicePending,lastPolledAt}', to_jsonb(${new Date(now).toISOString()}::text))`,
      updatedAt: new Date(),
    })
    .where(and(
      selfhostedRow(workspaceId),
      sql`${pendingPollId} = ${pollId}`,
      sql`(${integrationsTable.config} -> 'codexDevicePending' ->> 'lastPolledAt' IS NULL
        OR (${integrationsTable.config} -> 'codexDevicePending' ->> 'lastPolledAt')::timestamptz
          + make_interval(secs => (${integrationsTable.config} -> 'codexDevicePending' ->> 'intervalSec')::float8 - 0.5)
          <= ${new Date(now).toISOString()}::timestamptz)`,
    ))
    .returning({ id: integrationsTable.id });
  return rows.length > 0;
}

/** OpenAI said "slow down" (429). Poll less often from now on, as RFC 8628 `slow_down` does. */
const SLOW_DOWN_STEP_SEC = 5;

async function slowDown(workspaceId: string, pollId: string): Promise<number | null> {
  const rows = await getDbClient()
    .update(integrationsTable)
    .set({
      config: sql`jsonb_set(${integrationsTable.config}, '{codexDevicePending,intervalSec}',
        to_jsonb((${integrationsTable.config} -> 'codexDevicePending' ->> 'intervalSec')::int + ${SLOW_DOWN_STEP_SEC}::int))`,
      updatedAt: new Date(),
    })
    .where(and(selfhostedRow(workspaceId), sql`${pendingPollId} = ${pollId}`))
    .returning({ intervalSec: sql<number>`(${integrationsTable.config} -> 'codexDevicePending' ->> 'intervalSec')::int` });
  const intervalSec = rows[0]?.intervalSec ?? null;
  debugBus.recordEvent({
    service: 'codex_oauth',
    action: 'device_slow_down',
    summary: `OpenAI asked the Codex device sign-in to slow down; interval now ${intervalSec ?? '?'}s`,
    ok: true,
    workspaceId,
    meta: { intervalSec },
  });
  return intervalSec;
}

export interface CodexDevicePollOutcome {
  result: CodexDevicePollResult;
  /** Set when THIS poll stored the credential. */
  connected?: { reconnect: boolean; accountId?: string };
}

export interface CodexDevicePollOptions {
  /** Whether the workspace may add another Codex account; checked again before the exchange. */
  mayAddAccount?: () => Promise<boolean>;
}

/**
 * Step C once, and on success steps D and the save. Every query here runs on
 * its own (no transaction), so no row lock is held while OpenAI answers.
 */
export async function pollCodexDeviceAuth(workspaceId: string, pollId: string, options: CodexDevicePollOptions = {}): Promise<CodexDevicePollOutcome> {
  const config = await readSelfHostedConfig(workspaceId);
  const pending = config?.codexDevicePending;
  if (!pending || pending.pollId !== pollId) {
    const done = config?.codexDeviceDone;
    if (done?.pollId === pollId) {
      return { result: { status: 'complete', ...(done.accountId ? { accountId: done.accountId } : {}) } };
    }
    return { result: { status: 'expired', error: 'This sign-in is no longer active. Start it again.' } };
  }
  if (!isLive(pending)) {
    await claimPending(workspaceId, pollId);
    return { result: { status: 'expired', error: 'The code expired. Start the sign-in again.' } };
  }
  if (!(await reservePoll(workspaceId, pollId))) {
    // Polled again inside the interval (another tab, or a focus poll).
    return { result: { status: 'pending' } };
  }

  const upstream = await pollUpstream(workspaceId, decryptString(pending.deviceAuthIdEnc), pending.userCode);
  if (upstream.kind === 'pending') return { result: { status: 'pending' } };
  if (upstream.kind === 'slow_down') {
    const intervalSec = await slowDown(workspaceId, pollId);
    return { result: { status: 'pending', ...(intervalSec ? { intervalSec } : {}) } };
  }
  if (upstream.kind === 'denied') {
    await claimPending(workspaceId, pollId);
    return { result: { status: 'denied', error: upstream.detail } };
  }
  const adding = !pending.accountId && Boolean(pending.newAccount || pending.label);
  if (adding && options.mayAddAccount && !(await options.mayAddAccount())) {
    await claimPending(workspaceId, pollId);
    return { result: { status: 'failed', error: 'Adding more accounts is turned off for this workspace.' } };
  }
  if (!(await claimPending(workspaceId, pollId))) {
    // Another poll owns this code and is exchanging it now.
    return { result: { status: 'pending' } };
  }

  // The authorization code is single-use and the exchange may have spent it
  // even when the answer never arrived, so a failure here cannot be retried
  // with the same code. The user starts again with a new one.
  let tokens: Awaited<ReturnType<typeof postToken>>;
  try {
    tokens = await postToken({
      grant_type: 'authorization_code',
      client_id: CODEX_CLIENT_ID,
      code: upstream.authorizationCode,
      redirect_uri: CODEX_DEVICE_REDIRECT_URI,
      code_verifier: upstream.codeVerifier,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { result: { status: 'failed', error: `OpenAI did not finish the sign-in (${detail}). Start again to get a new code.` } };
  }
  try {
    if (!tokens.refresh_token) {
      throw new CodexDeviceAuthError('codex_device_auth_failed', 'OpenAI returned no refresh token, so the sign-in would stop working within the hour. Start again.');
    }
    const chatgptAccountId = chatgptAccountIdFrom(tokens.access_token) ?? idTokenAccountId(tokens.id_token);
    if (!chatgptAccountId) {
      throw new CodexDeviceAuthError(
        'codex_device_auth_failed',
        'OpenAI did not say which ChatGPT account this is, so Codex could not run on it. Check that the account has a ChatGPT subscription, then start again.',
      );
    }
    const credential = codexCredentialFrom({
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      accountId: chatgptAccountId,
      expiresIn: secondsUntilExp(tokens.access_token) ?? tokens.expires_in,
    });
    const accountId = await saveCredential(workspaceId, pending, credential);
    await patchSelfHostedConfig(workspaceId, {
      codexDeviceDone: { pollId, ...(accountId ? { accountId } : {}), at: new Date().toISOString() },
    });
    return {
      result: { status: 'complete', ...(accountId ? { accountId } : {}) },
      connected: { reconnect: Boolean(pending.accountId), ...(accountId ? { accountId } : {}) },
    };
  } catch (err) {
    return { result: { status: 'failed', error: err instanceof Error ? err.message : 'Could not finish the ChatGPT sign-in.' } };
  }
}

async function saveCredential(
  workspaceId: string,
  pending: CodexDevicePending,
  credential: ReturnType<typeof codexCredentialFrom>,
): Promise<string | undefined> {
  if (pending.accountId) {
    const target = await getFleetAccount(pending.accountId);
    if (!target || target.workspaceId !== workspaceId || target.kind !== 'codex_oauth') {
      throw new CodexDeviceAuthError('account_not_found', 'The account this sign-in was reconnecting is gone.');
    }
    await updateFleetAccountCredential(pending.accountId, credential);
    await clearExhaustedAccount(pending.accountId);
    return pending.accountId;
  }
  if (pending.newAccount || pending.label) {
    const added = await addFleetAccount(workspaceId, { kind: 'codex_oauth', credential, label: pending.label });
    return added.id;
  }
  const account = await upsertPrimaryFleetAccount(workspaceId, 'codex_oauth', credential);
  await clearExhaustedAgent(workspaceId, 'codex');
  return account.id;
}

/** The user stopped the sign-in. Only that sign-in is cleared, never a newer one. */
export async function cancelCodexDeviceAuth(workspaceId: string, pollId: string): Promise<boolean> {
  return claimPending(workspaceId, pollId);
}
