import { createHash, randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { ANTIGRAVITY_STATE_PATHS, type AntigravityLoginStatus, type AntigravityLoginStart, type AntigravityLoginComplete, type GoogleState } from '@talyn/shared';
import { runWithoutScope } from '../../db/client.js';
import { encryptString, decryptString } from '../tokenCrypto.js';
import { encodePtyFrame, PtyFrameDecoder } from '../workbenches/terminalBridge.js';
import { wakeCredentialResumes } from '../workbenches/limitResumeState.js';
import { WorkbenchError } from '../workbenches/errors.js';
import { addFleetAccount, getFleetAccountWithCredential, updateFleetAccountCredential, updateAntigravityLoginState, type StoredAntigravityLogin } from './accounts.js';
import { FleetClient, PTY_FRAME } from './client.js';
import { resolveFleetTarget, fleetApiToken, fleetGatewayToken } from './credentials.js';
import { claimAntigravityLogin, deleteAntigravityLogin, expiredAntigravityLogins, getAntigravityLogin, saveAntigravityLogin, updateAntigravityLogin, finishAntigravityLogin, type PendingAntigravityLogin } from './antigravityLoginStore.js';
import { requireAntigravity } from './antigravityAccess.js';

const TTL_MS = 10 * 60_000;
interface Login {
  client: FleetClient;
  box: string;
  stream?: Duplex;
  timer: ReturnType<typeof setTimeout>;
  canceled: boolean;
  detached?: boolean;
}
const pending = new Map<string, Login>();

export async function readAntigravityState(client: FleetClient, box: string): Promise<GoogleState> {
  const files: GoogleState['files'] = [];
  for (const path of ANTIGRAVITY_STATE_PATHS) {
    // The CLI runs as the guest user `fleet`, and fleet-init restores the files under its home.
    // The fleet's file API takes a path relative to cwd, never an absolute one.
    const result = await client.readFile(box, path, { cwd: '/home/fleet' });
    if (!result.supported || !result.data) throw new Error('The fleet cannot read Antigravity login files.');
    if (result.data.tooLarge || !result.data.content || Buffer.byteLength(result.data.content) > 64 * 1024) {
      throw new Error('The Antigravity login file is missing or too large.');
    }
    files.push({ path, contentB64: Buffer.from(result.data.content).toString('base64') });
  }
  return { files };
}

export function antigravityStateHash(state: GoogleState): string {
  return createHash('sha256').update(JSON.stringify(state.files.map(({ path, contentB64 }) => [path, contentB64]).sort())).digest('hex');
}

export async function captureAntigravityState(workspaceId: string, accountId: string, client: FleetClient, box: string, expectedHash?: string): Promise<boolean> {
  const account = await getFleetAccountWithCredential(accountId);
  if (!account || account.workspaceId !== workspaceId || account.kind !== 'antigravity_login' || account.reauthRequiredAt) return false;
  const prior = JSON.parse(decryptString((account.credential as StoredAntigravityLogin).stateEnc)) as GoogleState;
  if (expectedHash && antigravityStateHash(prior) !== expectedHash) return false;
  const next = await readAntigravityState(client, box);
  if (antigravityStateHash(prior) === antigravityStateHash(next)) return false;
  return updateAntigravityLoginState(workspaceId, account.id, account.credential as StoredAntigravityLogin, { stateEnc: encryptString(JSON.stringify(next)) });
}

const terminalStages = new Set(['connected', 'failed', 'canceled']);

async function destroy(loginId: string, login: Login): Promise<void> {
  login.canceled = true;
  clearTimeout(login.timer);
  login.stream?.destroy();
  await login.client.deleteSandbox(login.box);
  pending.delete(loginId);
}

async function fail(workspaceId: string, loginId: string, message: string): Promise<void> {
  await updateAntigravityLogin(workspaceId, loginId, { stage: 'failed', error: message, expiresAt: Date.now() + TTL_MS });
}

function background(work: () => Promise<void>): void {
  runWithoutScope(() => { void work().catch(() => undefined); });
}

function attach(stored: PendingAntigravityLogin, client: FleetClient): Login {
  const login: Login = { box: stored.box, client, canceled: false,
    timer: setTimeout(() => background(async () => {
      await fail(stored.workspaceId, stored.loginId, 'This sign-in expired. Start again.');
      await destroy(stored.loginId, login);
    }), Math.max(0, stored.expiresAt - Date.now())) };
  login.timer.unref();
  pending.set(stored.loginId, login);
  return login;
}

async function active(workspaceId: string, loginId: string): Promise<boolean> {
  const stored = await getAntigravityLogin(workspaceId, loginId);
  return Boolean(stored && !terminalStages.has(stored.stage) && stored.expiresAt > Date.now());
}

export async function getAntigravityLoginStatus(workspaceId: string, loginId: string): Promise<AntigravityLoginStatus> {
  const stored = await getAntigravityLogin(workspaceId, loginId);
  if (!stored) throw new WorkbenchError('This sign-in is no longer available. Start again.', 404, 'login_expired');
  if (!terminalStages.has(stored.stage) && stored.expiresAt <= Date.now()) {
    return { stage: 'failed', error: 'This sign-in expired. Start again.', startedAt: stored.startedAt ?? stored.expiresAt - TTL_MS };
  }
  return { stage: stored.stage ?? 'ready', startedAt: stored.startedAt ?? stored.expiresAt - TTL_MS,
    ...(stored.stage === 'ready' && stored.url ? { url: stored.url } : {}),
    ...(stored.stage === 'failed' ? { error: stored.error } : {}),
    ...(stored.stage === 'connected' ? { accountId: stored.accountId } : {}) };
}

async function cleanupStored(stored: PendingAntigravityLogin): Promise<void> {
  const local = pending.get(stored.loginId);
  if (local) return destroy(stored.loginId, local);
  if (stored.endpoint) {
    const client = new FleetClient(stored.endpoint, stored.gateway ? fleetGatewayToken() : fleetApiToken());
    await client.deleteSandbox(stored.box);
  }
}

export async function cancelAntigravityLogin(workspaceId: string, loginId: string): Promise<void> {
  await runWithoutScope(async () => {
    const stored = await getAntigravityLogin(workspaceId, loginId);
    if (!stored || terminalStages.has(stored.stage)) return;
    if (await updateAntigravityLogin(workspaceId, loginId, { stage: 'canceled' })) {
      const local = pending.get(loginId);
      if (local) local.canceled = true;
      background(() => cleanupStored(stored));
    }
  });
}

export async function startAntigravityLogin(workspaceId: string, accountId?: string): Promise<AntigravityLoginStart> {
  await requireAntigravity(workspaceId);
  if (accountId) {
    const account = await getFleetAccountWithCredential(accountId);
    if (!account || account.workspaceId !== workspaceId || account.kind !== 'antigravity_login') {
      throw new WorkbenchError('Antigravity account not found.', 404, 'account_not_found');
    }
  }
  return runWithoutScope(async () => {
    const previous = await getAntigravityLogin(workspaceId);
    if (previous) {
      if (terminalStages.has(previous.stage)) background(() => cleanupStored(previous));
      else await cancelAntigravityLogin(workspaceId, previous.loginId);
    }
    const loginId = randomUUID();
    const stored: PendingAntigravityLogin = { workspaceId, loginId, accountId,
      box: `talyn-agy-login-${loginId.replace(/-/g, '').slice(0, 24)}`,
      stage: 'starting_box', startedAt: Date.now(), expiresAt: Date.now() + TTL_MS };
    await saveAntigravityLogin(stored);
    background(() => startInBackground(stored));
    return { loginId, stage: 'starting_box' };
  });
}

async function startInBackground(stored: PendingAntigravityLogin): Promise<void> {
  const { workspaceId, loginId, box } = stored;
  let login: Login | undefined;
  let ready = false;
  let failure = 'The secure sandbox could not start. Try again.';
  try {
    const target = await resolveFleetTarget(workspaceId, { login: true });
    if (!target) throw new Error('Fleet unavailable');
    if (!await updateAntigravityLogin(workspaceId, loginId, { endpoint: target.endpoint, gateway: !target.host })) return;
    const client = new FleetClient(target.endpoint, target.token);
    login = attach(stored, client);
    await client.createSandbox({ id: box, workspaceId, provider: 'google', memMib: 4096, milliVcpu: 1000,
      idleTtlSec: 180, policy: { credentials: { github: 'none', anthropic: 'none', openai: 'none', google: 'none' }, egress: { mode: 'proxy' } } });
    if (login.canceled || !await active(workspaceId, loginId)) return;
    failure = 'The Antigravity CLI could not start. Try again.';
    if (!await updateAntigravityLogin(workspaceId, loginId, { stage: 'starting_cli' })) return;
    const stream = await client.openPty(box, { cols: PTY_COLS, rows: 40, session: loginId });
    login.stream = stream;
    watchStream(workspaceId, loginId, login);
    if (stream.destroyed) throw new Error('Sign-in stopped');
    if (login.canceled || !await active(workspaceId, loginId)) return;
    failure = 'Antigravity did not show a sign-in link. Try again.';
    const url = await waitForUrl(stream, () => updateAntigravityLogin(workspaceId, loginId, { stage: 'waiting_for_url' }));
    if (login.canceled || login.detached) return;
    ready = await updateAntigravityLogin(workspaceId, loginId, { stage: 'ready', url });
  } catch {
    if (!login?.detached) await fail(workspaceId, loginId, failure);
  } finally {
    if (login && !ready && !login.detached) await destroy(loginId, login).catch(() => undefined);
  }
}

function watchStream(workspaceId: string, loginId: string, login: Login): void {
  login.stream!.on('error', () => {
    if (login.detached) return;
    background(async () => {
      await fail(workspaceId, loginId, 'The sign-in process stopped. Start again.');
      await destroy(loginId, login);
    });
  });
}

// The fleet's PTY maximum. A full-screen CLI wraps a long OAuth URL at the
// window edge, and a wrapped URL loses its later parameters.
const PTY_COLS = 1000;

/**
 * The complete Google sign-in URL in the CLI output, or null. An OSC 8 link
 * target carries the whole URL even when the visible text wraps. A URL
 * without response_type was cut off and is never returned.
 */
export function extractSignInUrl(text: string): string | null {
  // eslint-disable-next-line no-control-regex
  const osc = /\x1b\]8;[^;\x07\x1b]*;(https:\/\/accounts\.google\.com\/[^\x07\x1b]+)(?:\x07|\x1b\\)/.exec(text);
  const plain = stripVTControlCharacters(text.replaceAll('\x1b', ' \x1b'));
  const candidates = [osc?.[1], /https:\/\/accounts\.google\.com\/[^\s]+(?=\s)/.exec(plain)?.[0]];
  return candidates.find((url): url is string => !!url && /[?&]response_type=/.test(url)) ?? null;
}

function waitForUrl(stream: Duplex, onMenu: () => Promise<boolean>): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    let menuAnswered = false;
    let menuProgress: Promise<boolean> | undefined;
    const decoder = new PtyFrameDecoder();
    const timeout = setTimeout(() => finish(new Error('No sign-in link')), 60_000);
    const finish = (error?: Error, url?: string) => {
      clearTimeout(timeout);
      stream.off('data', data);
      stream.off('error', failed);
      stream.off('close', closed);
      if (error) reject(error); else resolve(url!);
    };
    const failed = (error: Error) => finish(error);
    const closed = () => finish(new Error('Sign-in stopped'));
    const data = (chunk: Buffer) => {
      try {
        for (const frame of decoder.push(chunk)) {
          if (frame.type !== PTY_FRAME.DATA) continue;
          text = (text + frame.payload.toString('utf8')).slice(-64 * 1024);
          if (!menuAnswered && stripVTControlCharacters(text).includes('Select login method')) {
            menuAnswered = true;
            menuProgress = onMenu();
            void menuProgress.then((accepted) => {
              if (accepted && !stream.destroyed) stream.write(encodePtyFrame(PTY_FRAME.DATA, Buffer.from('\r')));
              else finish(new Error('Sign-in canceled'));
            }).catch(failed);
          }
          const url = extractSignInUrl(text);
          if (url) {
            void (menuProgress ?? Promise.resolve(true)).then((accepted) => {
              if (accepted) finish(undefined, url);
              else finish(new Error('Sign-in canceled'));
            }).catch(failed);
            return;
          }
        }
      } catch (error) { finish(error as Error); }
    };
    stream.on('data', data).once('error', failed).once('close', closed);
    stream.write(encodePtyFrame(PTY_FRAME.DATA, Buffer.from('exec env AGY_CLI_DISABLE_AUTO_UPDATE=true agy\n')));
  });
}

export async function completeAntigravityLogin(
  workspaceId: string, loginId: string, code: string, onConnected?: () => Promise<void>,
): Promise<AntigravityLoginComplete> {
  await requireAntigravity(workspaceId);
  if (!code.trim() || code.length > 4096 || Array.from(code).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw new WorkbenchError('Paste the sign-in code on one line.', 400, 'invalid_code');
  }
  return runWithoutScope(async () => {
    const stored = await getAntigravityLogin(workspaceId, loginId);
    if (!stored?.endpoint || !await claimAntigravityLogin(workspaceId, loginId)) {
      throw new WorkbenchError('This sign-in is no longer available. Start again.', 400, 'login_expired');
    }
    background(() => completeInBackground(stored, code.trim(), onConnected));
    return { stage: 'saving' };
  });
}

async function completeInBackground(stored: PendingAntigravityLogin, code: string, onConnected?: () => Promise<void>): Promise<void> {
  const { workspaceId, loginId } = stored;
  let login: Login | undefined;
  try {
    login = pending.get(loginId) ?? attach(stored,
      new FleetClient(stored.endpoint!, stored.gateway ? fleetGatewayToken() : fleetApiToken()));
    if (!login.stream) {
      login.stream = await login.client.openPty(login.box, { cols: PTY_COLS, rows: 40, session: loginId });
      watchStream(workspaceId, loginId, login);
    }
    if (login.canceled || !await active(workspaceId, loginId)) return;
    // Keep what the CLI prints after the code, so a failure can say why.
    let after = '';
    const afterDecoder = new PtyFrameDecoder();
    const collect = (chunk: Buffer) => {
      try {
        for (const frame of afterDecoder.push(chunk)) {
          if (frame.type === PTY_FRAME.DATA) after = (after + frame.payload.toString('utf8')).slice(-16 * 1024);
        }
      } catch { /* Diagnostics only. */ }
    };
    let schemeAnswered = false;
    const pty = login.stream;
    const onboarding = (chunk: Buffer) => {
      collect(chunk);
      // A first sign-in goes on to a colour scheme picker; Enter keeps the default.
      if (!schemeAnswered && stripVTControlCharacters(after).includes('Choose your color scheme')) {
        schemeAnswered = true;
        if (!pty.destroyed) pty.write(encodePtyFrame(PTY_FRAME.DATA, Buffer.from('\r')));
      }
    };
    login.stream.on('data', onboarding);
    login.stream.write(encodePtyFrame(PTY_FRAME.DATA, Buffer.from(`${code}\r`)));
    const deadline = Date.now() + 60_000;
    let state: GoogleState | undefined;
    let readError = '';
    try {
      while (Date.now() < deadline && !login.canceled && !login.detached) {
        if (!await active(workspaceId, loginId)) return;
        try { state = await readAntigravityState(login.client, login.box); break; }
        catch (err) { readError = err instanceof Error ? err.message : String(err); await delay(500); }
      }
    } finally {
      login.stream.off('data', onboarding);
    }
    if (login.detached) return;
    if (!state || login.canceled) {
      const said = cliTail(after, code);
      console.warn('[antigravity-login] sign-in incomplete', { workspaceId, loginId, readError: readError.slice(0, 300), cli: said });
      throw new SignInIncomplete(said ? `Antigravity did not complete sign-in: ${said.split('\n').at(-1)}` : '');
    }
    const credential = { stateEnc: encryptString(JSON.stringify(state)) };
    const connected = await finishAntigravityLogin(workspaceId, loginId, async () => {
      let id: string;
      if (stored.accountId) {
        const account = await getFleetAccountWithCredential(stored.accountId);
        if (!account || account.workspaceId !== workspaceId || account.kind !== 'antigravity_login') throw new Error('Account not found');
        await updateFleetAccountCredential(stored.accountId, credential, { wakeResumes: false });
        id = stored.accountId;
      } else {
        id = (await addFleetAccount(workspaceId, { kind: 'antigravity_login', credential }, { wakeResumes: false })).id;
      }
      await onConnected?.();
      return id;
    });
    // Resume checks use the pool, so they must follow the account transaction.
    if (connected) await wakeCredentialResumes(workspaceId, 'antigravity');
  } catch (err) {
    const detail = err instanceof SignInIncomplete && err.message ? `${err.message.slice(0, 240)}. Start again.` : 'Antigravity did not complete sign-in. Start again.';
    if (!login?.detached) await fail(workspaceId, loginId, detail);
  } finally {
    if (login && !login.detached) await destroy(loginId, login).catch(() => undefined);
  }
}

class SignInIncomplete extends Error {}

/** The CLI's last few printed lines, with escape codes and the pasted code removed. */
export function cliTail(output: string, code: string): string {
  const plain = stripVTControlCharacters(output.replaceAll('\x1b', ' \x1b')).replaceAll(code.trim(), '[code]');
  return plain.split(/\r?\n|\r/).map((line) => line.replace(/\s+/g, ' ').trim()).filter((line) => line && line !== '[code]').slice(-3).join('\n');
}

export async function sweepAntigravityLogins(): Promise<void> {
  await runWithoutScope(async () => {
    for (const stored of await expiredAntigravityLogins()) {
      try {
        await cleanupStored(stored);
        if (stored.retired || terminalStages.has(stored.stage)) await deleteAntigravityLogin(stored.workspaceId, stored.loginId);
        else await fail(stored.workspaceId, stored.loginId, 'This sign-in expired. Start again.');
      } catch { /* Keep the row so the next sweep can retry cleanup. */ }
    }
  });
}

export function detachAntigravityLogins(): void {
  for (const login of pending.values()) {
    login.detached = true;
    clearTimeout(login.timer);
    login.stream?.destroy();
  }
  pending.clear();
}
