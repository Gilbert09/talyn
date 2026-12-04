import '@testing-library/jest-dom';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CodexDeviceSignIn, FleetAccountView } from '@talyn/shared';
import { trackEvent } from '../renderer/lib/analytics';
import { FleetAccountsList } from '../renderer/components/settings/FleetAccountsList';

const startCodexDeviceSignIn = jest.fn();
const pollCodexDeviceSignIn = jest.fn();
const cancelCodexDeviceSignIn = jest.fn();
const codexSignIn = jest.fn();
const onChanged = jest.fn();
const openExternal = jest.fn();

jest.mock('../renderer/lib/api', () => ({
  ApiError: class extends Error { code?: string },
  api: {
    cloudProviders: {
      startCodexDeviceSignIn: (...args: unknown[]) => startCodexDeviceSignIn(...args),
      pollCodexDeviceSignIn: (...args: unknown[]) => pollCodexDeviceSignIn(...args),
      cancelCodexDeviceSignIn: (...args: unknown[]) => cancelCodexDeviceSignIn(...args),
      saveConfig: jest.fn(),
      fleetAccounts: { add: jest.fn() },
    },
  },
}));
jest.mock('../renderer/lib/analytics', () => ({ trackEvent: jest.fn() }));
jest.mock('../renderer/lib/openExternal', () => ({ openExternal: (...args: unknown[]) => openExternal(...args) }));

const SESSION: CodexDeviceSignIn = {
  pollId: 'p1',
  userCode: 'ABCD-EFGH',
  verificationUrl: 'https://auth.openai.com/codex/device',
  intervalSec: 5,
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
};

const stale: FleetAccountView = {
  id: 'cx', agent: 'codex', kind: 'codex_oauth', label: 'Work', priority: 1, needsReauth: true, held: null, usage: null, over: true,
};

function renderList(accounts: FleetAccountView[] = [], codexPending: CodexDeviceSignIn | null = null) {
  return render(<FleetAccountsList agent="codex" workspaceId="ws1" accounts={accounts} activeId={null}
    switchAtPercent={95} onChanged={onChanged} codexPending={codexPending} />);
}

beforeEach(() => {
  onChanged.mockResolvedValue(undefined);
  openExternal.mockResolvedValue(undefined);
  startCodexDeviceSignIn.mockResolvedValue({ ...SESSION, reused: false });
  pollCodexDeviceSignIn.mockResolvedValue({ status: 'pending' });
  cancelCodexDeviceSignIn.mockResolvedValue(undefined);
  (window as unknown as { electron: unknown }).electron = { codex: { signIn: codexSignIn } };
});
afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it('offers the code sign-in beside the browser sign-in and opens ChatGPT outside the app', async () => {
  renderList();
  fireEvent.click(screen.getByRole('button', { name: 'Connect Codex' }));
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Having trouble? Sign in with a code instead' }));
  expect((await screen.findByLabelText('ChatGPT sign-in code')).textContent).toBe('ABCD-EFGH');
  expect(startCodexDeviceSignIn).toHaveBeenCalledWith('ws1', { newAccount: true });
  expect(codexSignIn).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Open ChatGPT' }));
  expect(openExternal).toHaveBeenCalledWith('https://auth.openai.com/codex/device');
  expect(trackEvent).toHaveBeenCalledWith('cloud_provider_signin_started', { provider: 'selfhosted', agent: 'codex', method: 'codex_device' });
});

it('finishes when a poll says complete', async () => {
  renderList();
  fireEvent.click(screen.getByRole('button', { name: 'Connect Codex' }));
  fireEvent.click(screen.getByRole('button', { name: 'Having trouble? Sign in with a code instead' }));
  await screen.findByLabelText('ChatGPT sign-in code');
  pollCodexDeviceSignIn.mockResolvedValue({ status: 'complete', accountId: 'new' });
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  expect(pollCodexDeviceSignIn).toHaveBeenCalledWith('ws1', 'p1');
});

it('reconnects a stale account with a code', async () => {
  renderList([stale]);
  fireEvent.click(screen.getByRole('button', { name: 'Having trouble? Sign in with a code instead' }));
  await screen.findByLabelText('ChatGPT sign-in code');
  expect(startCodexDeviceSignIn).toHaveBeenCalledWith('ws1', { accountId: 'cx' });
});

it.each([
  ['a new account', [] as FleetAccountView[], SESSION],
  ['a stale account', [stale], { ...SESSION, accountId: 'cx' }],
])('shows the live code again for %s', async (_name, accounts, pending) => {
  renderList(accounts, pending);
  expect((await screen.findByLabelText('ChatGPT sign-in code')).textContent).toBe('ABCD-EFGH');
  expect(startCodexDeviceSignIn).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(cancelCodexDeviceSignIn).toHaveBeenCalledWith('ws1', 'p1');
  await waitFor(() => expect(screen.queryByLabelText('ChatGPT sign-in code')).not.toBeInTheDocument());
});

it('drops the code when the workspace changes', async () => {
  const view = renderList([], SESSION);
  expect(await screen.findByLabelText('ChatGPT sign-in code')).toBeInTheDocument();
  view.rerender(<FleetAccountsList agent="codex" workspaceId="ws2" accounts={[]} activeId={null}
    switchAtPercent={95} onChanged={onChanged} codexPending={null} />);
  expect(screen.queryByLabelText('ChatGPT sign-in code')).not.toBeInTheDocument();
});
