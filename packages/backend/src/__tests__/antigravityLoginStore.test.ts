import { afterEach, beforeEach, expect, it } from 'vitest';
import { workspaces } from '../db/schema.js';
import { claimAntigravityLogin, deleteAntigravityLogin, expiredAntigravityLogins, getAntigravityLogin, saveAntigravityLogin } from '../services/selfHosted/antigravityLoginStore.js';
import { addFleetAccount, getFleetAccountWithCredential, setFleetAccountReauth, updateAntigravityLoginState } from '../services/selfHosted/accounts.js';
import { encryptString } from '../services/tokenCrypto.js';
import { createTestDb, seedUser } from './helpers/testDb.js';

let testDb: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  process.env.TALYN_TOKEN_KEY = Buffer.alloc(32, 7).toString('base64');
  testDb = await createTestDb();
  await seedUser(testDb.db);
  await testDb.db.insert(workspaces).values({ id: 'workspace', ownerId: 'user-test', name: 'Test' });
});
afterEach(async () => { delete process.env.TALYN_TOKEN_KEY; await testDb.cleanup(); });

it('stores a pending sign-in and lets only one completion claim it', async () => {
  const login = { workspaceId: 'workspace', loginId: 'login', box: 'box', endpoint: 'https://fleet.test', gateway: true, expiresAt: Date.now() + 60_000 };
  await saveAntigravityLogin(login);
  expect(await getAntigravityLogin('workspace', 'login')).toEqual(login);
  expect(await getAntigravityLogin('other', 'login')).toBeNull();
  expect(await claimAntigravityLogin('other', 'login')).toBe(false);
  expect(await claimAntigravityLogin('workspace', 'login')).toBe(true);
  expect(await claimAntigravityLogin('workspace', 'login')).toBe(false);
  await deleteAntigravityLogin('workspace', 'different');
  expect(await getAntigravityLogin('workspace', 'login')).not.toBeNull();
  await deleteAntigravityLogin('workspace', 'login');
  expect(await getAntigravityLogin('workspace', 'login')).toBeNull();
});

it('finds expired sign-ins after a restart and refuses their completion', async () => {
  const login = { workspaceId: 'workspace', loginId: 'expired', box: 'box', endpoint: 'https://fleet.test', gateway: true, expiresAt: Date.now() - 1 };
  await saveAntigravityLogin(login);
  expect(await expiredAntigravityLogins()).toEqual([login]);
  expect(await claimAntigravityLogin('workspace', 'expired')).toBe(false);
});

it('does not overwrite a reconnect or clear a recorded rejection during capture', async () => {
  const prior = { stateEnc: encryptString('prior') };
  const next = { stateEnc: encryptString('next') };
  const account = await addFleetAccount('workspace', { kind: 'antigravity_login', credential: prior });
  expect(await updateAntigravityLoginState('workspace', account.id, prior, next)).toBe(true);
  expect(await updateAntigravityLoginState('workspace', account.id, prior, prior)).toBe(false);
  await setFleetAccountReauth(account.id, new Date());
  expect(await updateAntigravityLoginState('workspace', account.id, next, prior)).toBe(false);
  expect((await getFleetAccountWithCredential(account.id))?.credential).toEqual(next);
});
