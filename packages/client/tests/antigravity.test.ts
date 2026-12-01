import { beforeEach, expect, it, vi } from 'vitest';
import { cloudProviders, configureApiClient } from '../src/native';
import { response } from './helpers';

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  fetchMock.mockReset();
  configureApiClient({ baseUrl: 'https://example.test', clientVersion: 'test', getAccessToken: async () => 'token',
    recoverSession: async () => false, runtime: { fetch: fetchMock } });
});

it('uses the asynchronous sign-in contract and encodes status identifiers', async () => {
  fetchMock.mockResolvedValueOnce(response(200, { loginId: 'login/id', stage: 'starting_box' }));
  expect(await cloudProviders.startAntigravitySignIn('workspace/id')).toEqual({ loginId: 'login/id', stage: 'starting_box' });
  fetchMock.mockResolvedValueOnce(response(200, { stage: 'ready', url: 'https://accounts.google.com/test', startedAt: 123 }));
  expect(await cloudProviders.antigravitySignInStatus('workspace/id', 'login/id')).toMatchObject({ stage: 'ready', startedAt: 123 });
  expect(fetchMock).toHaveBeenLastCalledWith('https://example.test/api/v1/cloud-providers/selfhosted/antigravity/status?workspaceId=workspace%2Fid&loginId=login%2Fid', expect.objectContaining({ method: 'GET' }));
  fetchMock.mockResolvedValueOnce(response(200, { stage: 'saving' }));
  expect(await cloudProviders.completeAntigravitySignIn('workspace/id', 'login/id', 'code')).toEqual({ stage: 'saving' });
  expect(fetchMock).toHaveBeenLastCalledWith('https://example.test/api/v1/cloud-providers/selfhosted/antigravity/complete', expect.objectContaining({ method: 'POST', body: JSON.stringify({ workspaceId: 'workspace/id', loginId: 'login/id', code: 'code' }) }));
});
