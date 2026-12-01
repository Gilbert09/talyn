import { createHash, randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ANTIGRAVITY_STATE_PATHS, type GoogleState } from '@talyn/shared';
import { encryptString, decryptString } from '../tokenCrypto.js';
import { encodePtyFrame, PtyFrameDecoder } from '../workbenches/terminalBridge.js';
import { WorkbenchError } from '../workbenches/errors.js';
import { addFleetAccount, getFleetAccountWithCredential, updateFleetAccountCredential, updateAntigravityLoginState, type StoredAntigravityLogin } from './accounts.js';
import { FleetClient, PTY_FRAME } from './client.js';
import { resolveFleetTarget, fleetApiToken, fleetGatewayToken } from './credentials.js';
import { claimAntigravityLogin, deleteAntigravityLogin, expiredAntigravityLogins, getAntigravityLogin, saveAntigravityLogin } from './antigravityLoginStore.js';
import { requireAntigravity } from './antigravityAccess.js';

const TTL_MS = 10 * 60_000;
interface Login {
  workspaceId: string;
  accountId?: string;
  client: FleetClient;
  box: string;
  stream?: Duplex;
  timer: ReturnType<typeof setTimeout>;
  completing: boolean;
  canceled: boolean;
}
const pending = new Map<string, Login>();

export async function readAntigravityState(client: FleetClient, box: string): Promise<GoogleState> {
  const files: GoogleState['files'] = [];
  for (const path of ANTIGRAVITY_STATE_PATHS) {
    const result = await client.readFile(box, `/root/${path}`);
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

async function destroy(loginId: string, login: Login): Promise<void> {
  login.canceled = true;
  clearTimeout(login.timer);
  login.stream?.destroy();
  await login.client.deleteSandbox(login.box);
  await deleteAntigravityLogin(login.workspaceId, loginId);
  pending.delete(loginId);
}

export async function cancelAntigravityLogin(workspaceId: string, loginId: string): Promise<void> {
  const login = await restoreLogin(workspaceId, loginId);
  if (!login || login.workspaceId !== workspaceId) return;
  await destroy(loginId, login);
}

export async function startAntigravityLogin(workspaceId: string, accountId?: string): Promise<{ loginId: string; url: string }> {
  await requireAntigravity(workspaceId);
  if (accountId) {
    const account = await getFleetAccountWithCredential(accountId);
    if (!account || account.workspaceId !== workspaceId || account.kind !== 'antigravity_login') {
      throw new WorkbenchError('Antigravity account not found.', 404, 'account_not_found');
    }
  }
  const previous = await getAntigravityLogin(workspaceId);
  if (previous) await cancelAntigravityLogin(workspaceId, previous.loginId);
  const target = await resolveFleetTarget(workspaceId, { login: true });
  if (!target) throw new Error('The fleet is not available.');
  const client = new FleetClient(target.endpoint, target.token);
  const loginId = randomUUID();
  // The fleet caps a box name at 40 characters; a full UUID after the prefix is 52.
  const box = `talyn-agy-login-${loginId.replace(/-/g, '').slice(0, 24)}`;
  const login: Login = { workspaceId, accountId, client, box, completing: false, canceled: false,
    timer: setTimeout(() => { void destroy(loginId, login).catch(() => {
      login.timer = setTimeout(() => { void destroy(loginId, login).catch(() => undefined); }, 30_000);
      login.timer.unref();
    }); }, TTL_MS) };
  login.timer.unref();
  pending.set(loginId, login);
  try {
    await saveAntigravityLogin({ workspaceId, loginId, accountId, box, endpoint: target.endpoint, gateway: !target.host, expiresAt: Date.now() + TTL_MS });
    await client.createSandbox({ id: box, workspaceId, provider: 'google', memMib: 4096, milliVcpu: 1000,
      idleTtlSec: 180, policy: { credentials: { github: 'none', anthropic: 'none', openai: 'none', google: 'none' }, egress: { mode: 'proxy' } } });
    const stream = await client.openPty(box, { cols: 240, rows: 40, session: loginId });
    login.stream = stream;
    const url = await new Promise<string>((resolve, reject) => {
      let text = '';
      const decoder = new PtyFrameDecoder();
      const timeout = setTimeout(() => finish(new Error('Antigravity did not show a sign-in URL.')), 60_000);
      const finish = (error?: Error, foundUrl?: string) => {
        clearTimeout(timeout);
        stream.off('data', data);
        stream.off('error', failed);
        stream.off('close', closed);
        if (error) reject(error); else resolve(foundUrl!);
      };
      const failed = (error: Error) => finish(error);
      const closed = () => finish(new Error('The sign-in process stopped.'));
      const data = (chunk: Buffer) => {
        try {
          for (const frame of decoder.push(chunk)) {
            if (frame.type !== PTY_FRAME.DATA) continue;
            text = (text + frame.payload.toString('utf8')).slice(-64 * 1024);
            // The CLI can end the URL with an ANSI escape.
            // eslint-disable-next-line no-control-regex
            const match = /https:\/\/accounts\.google\.com\/[^\s\x1b]+(?=[\s\x1b])/.exec(text);
            if (match) finish(undefined, match[0]);
          }
        } catch (error) { finish(error as Error); }
      };
      stream.on('data', data).once('error', failed).once('close', closed);
      stream.write(encodePtyFrame(PTY_FRAME.DATA, Buffer.from('exec env AGY_CLI_DISABLE_AUTO_UPDATE=true agy\n')));
    });
    stream.on('error', () => { void destroy(loginId, login).catch(() => undefined); });
    return { loginId, url };
  } catch (error) {
    await destroy(loginId, login).catch(() => undefined);
    throw error;
  }
}

export async function completeAntigravityLogin(workspaceId: string, loginId: string, code: string): Promise<string> {
  await requireAntigravity(workspaceId);
  const login = await restoreLogin(workspaceId, loginId);
  if (!login || login.workspaceId !== workspaceId || login.completing || login.canceled) {
    throw new WorkbenchError('This sign-in is no longer available. Start again.', 400, 'login_expired');
  }
  if (!code.trim() || code.length > 4096 || Array.from(code).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw new WorkbenchError('Paste the sign-in code on one line.', 400, 'invalid_code');
  }
  if (!(await claimAntigravityLogin(workspaceId, loginId))) throw new WorkbenchError('This sign-in is no longer available. Start again.', 400, 'login_expired');
  login.completing = true;
  try {
    login.stream ??= await login.client.openPty(login.box, { cols: 240, rows: 40, session: loginId });
    login.stream.write(encodePtyFrame(PTY_FRAME.DATA, Buffer.from(`${code.trim()}\n`)));
    const deadline = Date.now() + 60_000;
    let state: GoogleState | undefined;
    while (Date.now() < deadline && !login.canceled) {
      try { state = await readAntigravityState(login.client, login.box); break; }
      catch { await delay(500); }
    }
    if (!state || login.canceled || !(await getAntigravityLogin(workspaceId, loginId))) throw new Error('Antigravity did not complete sign-in. Start again.');
    const credential = { stateEnc: encryptString(JSON.stringify(state)) };
    if (login.accountId) {
      const account = await getFleetAccountWithCredential(login.accountId);
      if (!account || account.workspaceId !== workspaceId || account.kind !== 'antigravity_login') throw new Error('Account not found.');
      await updateFleetAccountCredential(login.accountId, credential);
      return login.accountId;
    }
    return (await addFleetAccount(workspaceId, { kind: 'antigravity_login', credential })).id;
  } finally { await destroy(loginId, login); }
}

async function restoreLogin(workspaceId: string, loginId: string): Promise<Login | null> {
  const stored = await getAntigravityLogin(workspaceId, loginId);
  if (!stored) return null;
  const local = pending.get(loginId);
  if (local) return local;
  const login: Login = { workspaceId, accountId: stored.accountId, box: stored.box,
    client: new FleetClient(stored.endpoint, stored.gateway ? fleetGatewayToken() : fleetApiToken()),
    completing: Boolean(stored.completing), canceled: false,
    timer: setTimeout(() => { void destroy(loginId, login).catch(() => undefined); }, Math.max(0, stored.expiresAt - Date.now())) };
  login.timer.unref();
  pending.set(loginId, login);
  return login;
}

export async function sweepAntigravityLogins(): Promise<void> {
  for (const stored of await expiredAntigravityLogins()) {
    await cancelAntigravityLogin(stored.workspaceId, stored.loginId).catch(() => undefined);
  }
}

export function detachAntigravityLogins(): void {
  for (const login of pending.values()) { clearTimeout(login.timer); login.stream?.destroy(); }
  pending.clear();
}
