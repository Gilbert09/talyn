import { Duplex } from 'node:stream';
import type { Request, Response, Router } from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AntigravityLoginStatus, AntigravityLoginStart } from '@talyn/shared';
import { getScopedDb, runInScopedDb } from '../../db/client.js';
import { workspaces } from '../../db/schema.js';
import { cloudProviderRoutes } from '../../routes/cloudProviders.js';
import { FleetClient, PTY_FRAME } from '../../services/selfHosted/client.js';
import { detachAntigravityLogins } from '../../services/selfHosted/antigravityLogin.js';
import { getAntigravityLogin } from '../../services/selfHosted/antigravityLoginStore.js';
import { encodePtyFrame } from '../../services/workbenches/terminalBridge.js';
import { createTestDb, seedUser, TEST_USER_ID } from '../helpers/testDb.js';

let testDb: Awaited<ReturnType<typeof createTestDb>>;
let router: Router;
let stream: Duplex;
let writes: Buffer[];
beforeEach(async () => {
  testDb = await createTestDb();
  await seedUser(testDb.db);
  await seedUser(testDb.db, { id: 'other-user' });
  await testDb.db.insert(workspaces).values([
    { id: 'workspace', ownerId: TEST_USER_ID, name: 'Mine' },
    { id: 'other', ownerId: 'other-user', name: 'Other' },
  ]);
  vi.stubEnv('FLEET_ALLOWED', 'true');
  vi.stubEnv('ANTIGRAVITY_ENABLED', 'true');
  vi.stubEnv('FLEET_PINNED_ENDPOINT', 'https://fleet.test');
  vi.stubEnv('FLEET_API_TOKEN', 'test-token');
  vi.stubEnv('TALYN_TOKEN_KEY', Buffer.alloc(32, 7).toString('base64'));
  writes = [];
  stream = new Duplex({ read() {}, write(chunk, _encoding, done) { writes.push(chunk); done(); } });
  vi.spyOn(FleetClient.prototype, 'createSandbox').mockImplementation(async () => {
    expect(getScopedDb()).toBeUndefined();
    return {} as Awaited<ReturnType<FleetClient['createSandbox']>>;
  });
  vi.spyOn(FleetClient.prototype, 'openPty').mockImplementation(async () => {
    expect(getScopedDb()).toBeUndefined(); return stream;
  });
  vi.spyOn(FleetClient.prototype, 'deleteSandbox').mockImplementation(async () => {
    expect(getScopedDb()).toBeUndefined();
  });
  vi.spyOn(FleetClient.prototype, 'readFile').mockImplementation(async () => {
    expect(getScopedDb()).toBeUndefined();
    return { supported: true, data: { content: 'secret-file', tooLarge: false } } as Awaited<ReturnType<FleetClient['readFile']>>;
  });
  router = cloudProviderRoutes();
});
afterEach(async () => {
  detachAntigravityLogins(); stream.destroy();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await testDb.cleanup();
});

// Invoke the Express handler directly, so these tests need no listening port.
async function request<T>(action: string, input: Record<string, unknown>) {
  const layers = (router as unknown as { stack: Array<{ route?: {
    path: string; stack: Array<{ handle(req: Request, res: Response): Promise<unknown> }>;
  } }> }).stack;
  const route = layers.find((layer) => layer.route?.path === `/selfhosted/antigravity/${action}`)!.route!;
  let status = 200;
  let body: { data: T; error?: string };
  const req = { body: input, query: input, user: { id: TEST_USER_ID } } as unknown as Request;
  const res = { status(value: number) { status = value; return this; }, json(value: typeof body) { body = value; return this; } } as unknown as Response;
  await runInScopedDb(testDb.db, () => route.stack[0].handle(req, res));
  return { status, body: body! };
}
const status = (loginId: string) => request<AntigravityLoginStatus>('status', { workspaceId: 'workspace', loginId });
function output(text: string) { stream.push(encodePtyFrame(PTY_FRAME.DATA, Buffer.from(text))); }
async function ready() {
  const result = await request<AntigravityLoginStart>('start', { workspaceId: 'workspace' });
  const { loginId } = result.body.data;
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  output('Select login method:\r\n > 1. Google OAuth');
  await vi.waitFor(async () => expect((await status(loginId)).body.data.stage).toBe('waiting_for_url'));
  output('https://accounts.google.com/auth?response_type=code&state=test\x1b[4G');
  await vi.waitFor(async () => expect((await status(loginId)).body.data.stage).toBe('ready'));
  return loginId;
}

it('returns start before a slow fleet create and reports each startup stage', async () => {
  let release!: () => void;
  vi.mocked(FleetClient.prototype.createSandbox).mockImplementation(async () => {
    expect(getScopedDb()).toBeUndefined();
    await new Promise<void>((resolve) => { release = resolve; });
    return {} as Awaited<ReturnType<FleetClient['createSandbox']>>;
  });
  const result = await request<AntigravityLoginStart>('start', { workspaceId: 'workspace' });
  expect(result.status).toBe(200);
  expect(result.body.data).toMatchObject({ loginId: expect.any(String), stage: 'starting_box' });
  const { loginId } = result.body.data;
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  expect((await status(loginId)).body.data.stage).toBe('starting_box');
  release();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect((await status(loginId)).body.data.stage).toBe('starting_cli');
  output('Select login method:\r\n > 1. Google OAuth');
  await vi.waitFor(async () => expect((await status(loginId)).body.data.stage).toBe('waiting_for_url'));
  output('https://accounts.google.com/auth?response_type=code&state=test\n');
  await vi.waitFor(async () => expect((await status(loginId)).body.data.stage).toBe('ready'));
  detachAntigravityLogins();
  expect((await status(loginId)).body.data).toEqual({ stage: 'ready', url: 'https://accounts.google.com/auth?response_type=code&state=test', startedAt: expect.any(Number) });
});

it('accepts completion before files arrive and persists the connected account', async () => {
  const loginId = await ready();
  let release!: () => void;
  vi.mocked(FleetClient.prototype.readFile).mockImplementationOnce(async () => {
    expect(getScopedDb()).toBeUndefined();
    await new Promise<void>((resolve) => { release = resolve; });
    return { supported: true, data: { content: 'secret-file' } } as Awaited<ReturnType<FleetClient['readFile']>>;
  });
  expect((await request('complete', { workspaceId: 'workspace', loginId, code: 'code' })).body.data).toEqual({ stage: 'saving' });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  expect((await status(loginId)).body.data.stage).toBe('saving');
  expect((await request('complete', { workspaceId: 'workspace', loginId, code: 'code' })).status).toBe(400);
  release();
  await vi.waitFor(async () => expect((await status(loginId)).body.data).toMatchObject({ stage: 'connected', accountId: expect.any(String) }));
  await vi.waitFor(() => expect(FleetClient.prototype.deleteSandbox).toHaveBeenCalled());
});

it('reports failure without exposing a fleet error', async () => {
  vi.mocked(FleetClient.prototype.createSandbox).mockRejectedValue(new Error('secret-state'));
  const result = await request<AntigravityLoginStart>('start', { workspaceId: 'workspace' });
  await vi.waitFor(async () => expect((await status(result.body.data.loginId)).body.data).toMatchObject({ stage: 'failed', error: 'The secure sandbox could not start. Try again.' }));
  await vi.waitFor(() => expect(FleetClient.prototype.deleteSandbox).toHaveBeenCalled());
});

it('cancels and destroys the box while retaining its status', async () => {
  const loginId = await ready();
  expect((await request('cancel', { workspaceId: 'workspace', loginId })).status).toBe(200);
  await vi.waitFor(() => expect(FleetClient.prototype.deleteSandbox).toHaveBeenCalled());
  expect((await status(loginId)).body.data.stage).toBe('canceled');
  expect((await request('complete', { workspaceId: 'workspace', loginId, code: 'code' })).status).toBe(400);
});

it.each(['start', 'status', 'complete', 'cancel'])('checks workspace access for %s', async (action) => {
  const result = await request(action, { workspaceId: 'other', loginId: 'id', code: 'code' });
  expect(result.status).toBe(404);
  expect(FleetClient.prototype.createSandbox).not.toHaveBeenCalled();
  expect(await getAntigravityLogin('other')).toBeNull();
});

it.each(['start', 'status', 'complete', 'cancel'])('checks the feature gate for %s', async (action) => {
  vi.stubEnv('ANTIGRAVITY_ENABLED', 'false');
  expect((await request(action, { workspaceId: 'workspace', loginId: 'id', code: 'code' })).status).toBe(403);
});
