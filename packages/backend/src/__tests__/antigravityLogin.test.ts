import { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingAntigravityLogin } from '../services/selfHosted/antigravityLoginStore.js';
import { getScopedDb, runInScopedDb, type Database } from '../db/client.js';
import { ANTIGRAVITY_STATE_PATHS } from '@talyn/shared';

vi.mock('node:timers/promises', () => ({ setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)) }));

const savedLogins = vi.hoisted(() => new Map<string, PendingAntigravityLogin>());
vi.mock('../services/selfHosted/antigravityLoginStore.js', () => ({
  saveAntigravityLogin: async (login: PendingAntigravityLogin) => { expect(getScopedDb()).toBeUndefined(); savedLogins.set(login.loginId, { ...login }); },
  getAntigravityLogin: async (workspace: string, id?: string) => [...savedLogins.values()].find((login) => login.workspaceId === workspace && (!id || login.loginId === id)) ?? null,
  claimAntigravityLogin: async (workspace: string, id: string) => {
    expect(getScopedDb()).toBeUndefined();
    const login = savedLogins.get(id);
    if (!login || login.workspaceId !== workspace || login.stage !== 'ready') return false;
    login.completing = true; login.stage = 'saving'; return true;
  },
  updateAntigravityLogin: async (workspace: string, id: string, patch: Partial<PendingAntigravityLogin>) => {
    expect(getScopedDb()).toBeUndefined();
    const login = savedLogins.get(id);
    if (!login || login.workspaceId !== workspace || ['connected', 'failed', 'canceled'].includes(login.stage)) return false;
    Object.assign(login, patch); return true;
  },
  finishAntigravityLogin: async (_workspace: string, id: string, save: () => Promise<string>) => {
    expect(getScopedDb()).toBeUndefined();
    const login = savedLogins.get(id);
    if (login?.stage !== 'saving') return false;
    login.accountId = await save(); login.stage = 'connected'; return true;
  },
  deleteAntigravityLogin: async (_workspace: string, id: string) => { savedLogins.delete(id); },
  expiredAntigravityLogins: async () => [...savedLogins.values()].filter((login) => login.expiresAt <= Date.now()),
}));
const mocks = vi.hoisted(() => ({ create: vi.fn(), pty: vi.fn(), read: vi.fn(), destroy: vi.fn(), add: vi.fn(), get: vi.fn(), update: vi.fn(), capture: vi.fn(), gate: vi.fn() }));
vi.mock('../services/workbenches/limitResumeState.js', () => ({ wakeCredentialResumes: async () => undefined }));
vi.mock('../services/workbenches/errors.js', () => ({ WorkbenchError: class extends Error { constructor(message: string, readonly status: number, readonly code: string) { super(message); } } }));
vi.mock('../services/selfHosted/client.js', () => ({ PTY_FRAME: { DATA: 0 }, FleetClient: class {
  createSandbox = mocks.create; openPty = mocks.pty; readFile = mocks.read; deleteSandbox = mocks.destroy;
} }));
vi.mock('../services/selfHosted/credentials.js', () => ({ resolveFleetTarget: async () => ({ endpoint: 'fleet', token: 'deployment-token' }), fleetApiToken: () => 'deployment-token', fleetGatewayToken: () => 'deployment-token' }));
vi.mock('../services/selfHosted/antigravityAccess.js', () => ({ requireAntigravity: mocks.gate }));
vi.mock('../services/selfHosted/accounts.js', () => ({ addFleetAccount: mocks.add, getFleetAccountWithCredential: mocks.get, updateFleetAccountCredential: mocks.update, updateAntigravityLoginState: mocks.capture }));
vi.mock('../services/workbenches/terminalBridge.js', () => ({
  encodePtyFrame: (_type: number, payload: Buffer) => payload,
  PtyFrameDecoder: class { push(payload: Buffer) { return [{ type: 0, payload }]; } },
}));
import { getAntigravityLoginStatus, sweepAntigravityLogins, cancelAntigravityLogin, captureAntigravityState, detachAntigravityLogins, completeAntigravityLogin, startAntigravityLogin, extractSignInUrl, cliTail } from '../services/selfHosted/antigravityLogin.js';
import { decryptString, encryptString } from '../services/tokenCrypto.js';
import type { FleetClient } from '../services/selfHosted/client.js';

let stream: Duplex;
let writes: string[];
let autoUrl: boolean;
const logins: string[] = [];
beforeEach(() => {
  vi.clearAllMocks(); savedLogins.clear(); autoUrl = true;
  mocks.create.mockImplementation(async () => { expect(getScopedDb()).toBeUndefined(); });
  mocks.destroy.mockResolvedValue(undefined);
  process.env.TALYN_TOKEN_KEY = Buffer.alloc(32, 7).toString('base64');
  writes = [];
  stream = new Duplex({ read() {}, write(chunk, _encoding, done) {
    writes.push(chunk.toString());
    if (autoUrl && chunk.toString().includes(' agy')) queueMicrotask(() => {
      stream.push('Authentication required: https://accounts.google.com/o/oauth2/auth?client_id=test&response_type=code&state=');
      stream.push('opaque\n');
    });
    done();
  } });
  mocks.pty.mockResolvedValue(stream);
  mocks.read.mockImplementation(async (_box, path: string) => ({ supported: true, data: { content: path.includes('oauth-token') ? 'opaque-token' : 'opaque-scope' } }));
  mocks.add.mockResolvedValue({ id: 'account' });
  mocks.capture.mockResolvedValue(true);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const id of logins.splice(0)) await cancelAntigravityLogin('workspace', id);
  detachAntigravityLogins();
  stream.destroy();
  delete process.env.TALYN_TOKEN_KEY;
});

async function start() {
  const result = await runInScopedDb({} as Database, () => startAntigravityLogin('workspace'));
  logins.push(result.loginId);
  await vi.waitFor(() => expect(savedLogins.get(result.loginId)?.stage).toBe('ready'));
  return { ...result, ...await getAntigravityLoginStatus('workspace', result.loginId) };
}
async function complete(loginId: string, code: string) {
  expect(await runInScopedDb({} as Database, () => completeAntigravityLogin('workspace', loginId, code))).toEqual({ stage: 'saving' });
  await vi.waitFor(() => expect(savedLogins.get(loginId)?.stage).toBe('connected'));
  await vi.waitFor(() => expect(mocks.destroy).toHaveBeenCalled());
  return (await getAntigravityLoginStatus('workspace', loginId)).accountId;
}

describe('Antigravity login', () => {
  it('accepts start before the fleet responds and leaves the owner scope', async () => {
    let release!: () => void;
    mocks.create.mockImplementation(() => {
      expect(getScopedDb()).toBeUndefined();
      return new Promise<void>((resolve) => { release = resolve; });
    });
    const login = await runInScopedDb({} as Database, () => startAntigravityLogin('workspace'));
    logins.push(login.loginId);
    expect(login.stage).toBe('starting_box');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(await getAntigravityLoginStatus('workspace', login.loginId)).toMatchObject({ stage: 'starting_box', startedAt: expect.any(Number) });
    release();
    await vi.waitFor(() => expect(savedLogins.get(login.loginId)?.stage).toBe('ready'));
  });

  it('answers the captured raw-mode menu once before reading the URL', async () => {
    autoUrl = false;
    const login = await startAntigravityLogin('workspace'); logins.push(login.loginId);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    const captured = '\x1b[>q\x1b[c\x1b[?2026$p\x1b[?2027$p\x1b]11;?\x07\x1b]7501;?\x07\x1b[>4m\x1b[?1049h\x1b[?25l\x1b[?5W\x1b[?2004h\x1b[>4;2m\x1b[>5u\x1b[?u\x1b[H\x1b[2J\n' +
      '...logo lines...\n Welcome to the Antigravity CLI. You are currently not signed in.\r\n Select login method:\r\n > 1. Google OAuth\n' +
      '\x1b[4G2. Use a Google Cloud project\n\x1b[4G\x1b[1m↑/↓\x1b[m Navigate · \x1b[1menter\x1b[m Select';
    stream.push(captured.slice(0, 100)); stream.push(captured.slice(100));
    stream.push(captured);
    await vi.waitFor(() => expect(writes.filter((value) => value === '\r')).toHaveLength(1));
    stream.push('\x1b]8;;https://accounts.google.com/auth?response_type=code&state=opaque\x1b\\https://accounts.google.com/auth?response_type=code&state=opaque\x1b]8;;\x1b\\\x1b[4G');
    await vi.waitFor(() => expect(savedLogins.get(login.loginId)?.stage).toBe('ready'));
    expect((await getAntigravityLoginStatus('workspace', login.loginId)).url).toBe('https://accounts.google.com/auth?response_type=code&state=opaque');
    await complete(login.loginId, 'code');
    expect(writes.at(-1)).toBe('code\r');
  });

  it('reports a safe failure and destroys the box', async () => {
    mocks.create.mockRejectedValue(new Error('secret-state-in-fleet-error'));
    const login = await startAntigravityLogin('workspace'); logins.push(login.loginId);
    await vi.waitFor(() => expect(savedLogins.get(login.loginId)?.stage).toBe('failed'));
    expect(await getAntigravityLoginStatus('workspace', login.loginId)).toMatchObject({ error: 'The secure sandbox could not start. Try again.' });
    await vi.waitFor(() => expect(mocks.destroy).toHaveBeenCalled());
  });

  it('keeps cancellation when a slow create finishes', async () => {
    let release!: () => void;
    mocks.create.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    const login = await startAntigravityLogin('workspace'); logins.push(login.loginId);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await cancelAntigravityLogin('workspace', login.loginId);
    release();
    await vi.waitFor(() => expect(mocks.destroy).toHaveBeenCalledTimes(2));
    expect((await getAntigravityLoginStatus('workspace', login.loginId)).stage).toBe('canceled');
    expect(mocks.pty).not.toHaveBeenCalled();
  });

  it('cleans up expired stored logins after a restart', async () => {
    const login = await start(); detachAntigravityLogins();
    savedLogins.get(login.loginId)!.expiresAt = Date.now() - 1;
    await sweepAntigravityLogins();
    expect(savedLogins.get(login.loginId)?.stage).toBe('failed');
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it('captures the URL, submits the code, encrypts both files, and deletes the box', async () => {
    const login = await start();
    expect(login.url).toBe('https://accounts.google.com/o/oauth2/auth?client_id=test&response_type=code&state=opaque');
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'workspace', provider: 'google', policy: expect.objectContaining({ credentials: { github: 'none', anthropic: 'none', openai: 'none', google: 'none' } }) }));
    expect(await complete(login.loginId, 'manual-code')).toBe('account');
    expect(writes.at(-1)).toBe('manual-code\r');
    const stored = mocks.add.mock.calls[0][1].credential;
    expect(JSON.stringify(stored)).not.toContain('opaque-token');
    expect(mocks.read.mock.calls.map(([, path, opts]) => [path, opts])).toEqual(ANTIGRAVITY_STATE_PATHS.map((path) => [path, { cwd: '/home/fleet' }]));
    expect(JSON.parse(decryptString(stored.stateEnc))).toEqual({ files: ANTIGRAVITY_STATE_PATHS.map((path, i) => ({ path, contentB64: Buffer.from(i ? 'opaque-scope' : 'opaque-token').toString('base64') })) });
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });
  it('answers the first-run colour scheme picker after the code', async () => {
    const login = await start();
    let answered = false;
    mocks.read.mockImplementation(async (_box, path: string) => {
      if (!answered) throw new Error('not written yet');
      return { supported: true, data: { content: path.includes('oauth-token') ? 'opaque-token' : 'opaque-scope' } };
    });
    const done = complete(login.loginId, 'manual-code');
    await vi.waitFor(() => expect(writes).toContain('manual-code\r'));
    stream.push('Welcome to Antigravity CLI ! Choose your color scheme:\n');
    await vi.waitFor(() => expect(writes.at(-1)).toBe('\r'));
    answered = true;
    expect(await done).toBe('account');
  });
  it('names the login box within the fleet name rules', async () => {
    await start();
    const id = mocks.create.mock.calls.at(-1)[0].id as string;
    // internal/control/boxnames.go: at most 40 characters, no "--", no edge hyphen.
    expect(id.length).toBeLessThanOrEqual(40);
    expect(id).not.toContain('--');
    expect(id).toMatch(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/);
  });
  it('completes through the saved PTY session after a backend restart', async () => {
    const login = await start();
    detachAntigravityLogins();
    const replacement = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
    mocks.pty.mockResolvedValue(replacement);
    expect(await complete(login.loginId, 'code')).toBe('account');
    expect(mocks.pty).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ session: login.loginId }));
    replacement.destroy();
  });
  it.each(['code\rcommand', 'code\ncommand', 'code\x1bcommand', 'code\x00command', 'code\x7fcommand', '', 'x'.repeat(4097)])('refuses invalid code %#', async (code) => {
    const login = await start();
    await expect(completeAntigravityLogin('workspace', login.loginId, code)).rejects.toThrow('one line');
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('reports a missing URL after the deadline and destroys the box', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    autoUrl = false;
    const login = await startAntigravityLogin('workspace'); logins.push(login.loginId);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await getAntigravityLoginStatus('workspace', login.loginId)).toMatchObject({ stage: 'failed', error: 'Antigravity did not show a sign-in link. Try again.' });
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it('reports a file timeout as a failed sign-in', async () => {
    vi.useFakeTimers();
    const login = await start();
    mocks.read.mockRejectedValue(new Error('not ready'));
    expect(await completeAntigravityLogin('workspace', login.loginId, 'code')).toEqual({ stage: 'saving' });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await getAntigravityLoginStatus('workspace', login.loginId)).toMatchObject({ stage: 'failed', error: 'Antigravity did not complete sign-in. Start again.' });
    expect(mocks.add).not.toHaveBeenCalled();
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it('does not store an account if cancellation arrives during a file read', async () => {
    const login = await start();
    let release!: () => void;
    mocks.read.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { supported: true, data: { content: 'token' } };
    });
    await completeAntigravityLogin('workspace', login.loginId, 'code');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await cancelAntigravityLogin('workspace', login.loginId);
    release();
    await vi.waitFor(() => expect(mocks.destroy).toHaveBeenCalledTimes(2));
    expect((await getAntigravityLoginStatus('workspace', login.loginId)).stage).toBe('canceled');
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('handles a PTY error after restoring a login', async () => {
    const login = await start();
    detachAntigravityLogins();
    const replacement = new Duplex({ read() {}, write(_chunk, _encoding, done) {
      done(); queueMicrotask(() => replacement.destroy(new Error('private transport detail')));
    } });
    mocks.pty.mockResolvedValue(replacement);
    mocks.read.mockRejectedValue(new Error('not ready'));
    await completeAntigravityLogin('workspace', login.loginId, 'code');
    await vi.waitFor(() => expect(savedLogins.get(login.loginId)?.stage).toBe('failed'));
    expect((await getAntigravityLoginStatus('workspace', login.loginId)).error).toBe('The sign-in process stopped. Start again.');
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('refuses another workspace and control characters', async () => {
    const login = await start();
    await expect(completeAntigravityLogin('other', login.loginId, 'code')).rejects.toThrow('no longer available');
    await expect(completeAntigravityLogin('workspace', login.loginId, 'code\ncommand')).rejects.toThrow('one line');
    expect(mocks.add).not.toHaveBeenCalled();
  });
  it('destroys an abandoned box at the deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });
  it('refuses a reconnect to another workspace account', async () => {
    mocks.get.mockResolvedValue({ workspaceId: 'other', kind: 'antigravity_login' });
    await expect(startAntigravityLogin('workspace', 'foreign')).rejects.toThrow('not found');
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it.each([false, true])('stores refreshed files only when changed: %s', async (changed) => {
    const files = ANTIGRAVITY_STATE_PATHS.map((path, i) => ({ path, contentB64: Buffer.from(i ? 'opaque-scope' : changed ? 'old-token' : 'opaque-token').toString('base64') }));
    mocks.get.mockResolvedValue({ id: 'account', workspaceId: 'workspace', kind: 'antigravity_login', credential: { stateEnc: encryptString(JSON.stringify({ files })) } });
    expect(await captureAntigravityState('workspace', 'account', { readFile: mocks.read } as unknown as FleetClient, 'box')).toBe(changed);
    expect(mocks.capture).toHaveBeenCalledTimes(changed ? 1 : 0);
  });
});


describe('extractSignInUrl', () => {
  const full = 'https://accounts.google.com/o/oauth2/auth?client_id=abc.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=xyz';
  it.each([
    ['a whole URL on one line', `Open this link:\r\n ${full}\r\n`, full],
    ['the hidden OSC 8 target of a wrapped link', `\x1b]8;;${full}\x1b\\${full.slice(0, 60)}\r\n${full.slice(60)}\x1b]8;;\x1b\\\r\n`, full],
    ['a URL cut off before response_type', `Open this link:\r\n ${full.slice(0, 90)}\r\n`, null],
    ['no URL', 'Select login method:\r\n', null],
  ])('%s', (_label, text, want) => {
    expect(extractSignInUrl(text)).toBe(want);
  });
});

describe('cliTail', () => {
  it.each([
    ['keeps the last three lines and drops escapes', '\x1b[2Kline one\r\nline two\r\n\x1b[1mError:\x1b[m token exchange failed\r\nline four\r\n', 'line two\nError: token exchange failed\nline four'],
    ['removes the pasted code', 'Enter code: 4/abc-secret\r\nInvalid code 4/abc-secret\r\n', 'Enter code: [code]\nInvalid code [code]'],
    ['drops a line that is only the echoed code', '4/abc-secret\r\nDone\r\n', 'Done'],
    ['answers empty for no output', '', ''],
  ])('%s', (_label, output, want) => {
    expect(cliTail(output, '4/abc-secret')).toBe(want);
  });
});
