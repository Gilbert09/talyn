import { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANTIGRAVITY_STATE_PATHS } from '@talyn/shared';

const savedLogins = vi.hoisted(() => new Map<string, { workspaceId: string; loginId: string; completing?: boolean }>());
vi.mock('../services/selfHosted/antigravityLoginStore.js', () => ({
  saveAntigravityLogin: async (login: { workspaceId: string; loginId: string }) => { savedLogins.set(login.loginId, login); },
  getAntigravityLogin: async (workspace: string, id?: string) => [...savedLogins.values()].find((login) => login.workspaceId === workspace && (!id || login.loginId === id)) ?? null,
  claimAntigravityLogin: async (_workspace: string, id: string) => { const login = savedLogins.get(id); if (!login || login.completing) return false; login.completing = true; return true; },
  deleteAntigravityLogin: async (_workspace: string, id: string) => { savedLogins.delete(id); },
  expiredAntigravityLogins: async () => [],
}));
const mocks = vi.hoisted(() => ({ create: vi.fn(), pty: vi.fn(), read: vi.fn(), destroy: vi.fn(), add: vi.fn(), get: vi.fn(), update: vi.fn(), capture: vi.fn(), gate: vi.fn() }));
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
import { cancelAntigravityLogin, captureAntigravityState, detachAntigravityLogins, completeAntigravityLogin, startAntigravityLogin } from '../services/selfHosted/antigravityLogin.js';
import { decryptString, encryptString } from '../services/tokenCrypto.js';
import type { FleetClient } from '../services/selfHosted/client.js';

let stream: Duplex;
let writes: string[];
const logins: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  process.env.TALYN_TOKEN_KEY = Buffer.alloc(32, 7).toString('base64');
  writes = [];
  stream = new Duplex({ read() {}, write(chunk, _encoding, done) {
    writes.push(chunk.toString());
    if (chunk.toString().includes(' agy')) queueMicrotask(() => {
      stream.push('Authentication required: https://accounts.google.com/o/oauth2/auth?client_id=test&state=');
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
  stream.destroy();
  delete process.env.TALYN_TOKEN_KEY;
});

async function start() { const result = await startAntigravityLogin('workspace'); logins.push(result.loginId); return result; }

describe('Antigravity login', () => {
  it('captures the URL, submits the code, encrypts both files, and deletes the box', async () => {
    const login = await start();
    expect(login.url).toBe('https://accounts.google.com/o/oauth2/auth?client_id=test&state=opaque');
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'workspace', provider: 'google', policy: expect.objectContaining({ credentials: { github: 'none', anthropic: 'none', openai: 'none', google: 'none' } }) }));
    expect(await completeAntigravityLogin('workspace', login.loginId, 'manual-code')).toBe('account');
    expect(writes.at(-1)).toBe('manual-code\n');
    const stored = mocks.add.mock.calls[0][1].credential;
    expect(JSON.stringify(stored)).not.toContain('opaque-token');
    expect(JSON.parse(decryptString(stored.stateEnc))).toEqual({ files: ANTIGRAVITY_STATE_PATHS.map((path, i) => ({ path, contentB64: Buffer.from(i ? 'opaque-scope' : 'opaque-token').toString('base64') })) });
    expect(mocks.destroy).toHaveBeenCalledOnce();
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
    expect(await completeAntigravityLogin('workspace', login.loginId, 'code')).toBe('account');
    expect(mocks.pty).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ session: login.loginId }));
    replacement.destroy();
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
