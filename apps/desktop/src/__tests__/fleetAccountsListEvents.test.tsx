import '@testing-library/jest-dom';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FleetAccountView } from '@talyn/shared';
import { ApiError } from '../renderer/lib/api';
import { trackEvent } from '../renderer/lib/analytics';
import { FleetAccountsList } from '../renderer/components/settings/FleetAccountsList';

const add = jest.fn();
const saveConfig = jest.fn();
const startClaudeSignIn = jest.fn();
const completeClaudeSignIn = jest.fn();
const claudeSignInPending = jest.fn();
const cancelClaudeSignIn = jest.fn();
const codexSignIn = jest.fn();
const onChanged = jest.fn();

jest.mock('../renderer/lib/api', () => ({
  ApiError: class extends Error { code?: string },
  api: {
    cloudProviders: {
      startClaudeSignIn: (...args: unknown[]) => startClaudeSignIn(...args),
      completeClaudeSignIn: (...args: unknown[]) => completeClaudeSignIn(...args),
      claudeSignInPending: (...args: unknown[]) => claudeSignInPending(...args),
      cancelClaudeSignIn: (...args: unknown[]) => cancelClaudeSignIn(...args),
      saveConfig: (...args: unknown[]) => saveConfig(...args),
      fleetAccounts: { add: (...args: unknown[]) => add(...args) },
    },
  },
}));
jest.mock('../renderer/lib/analytics', () => ({ trackEvent: jest.fn() }));
const openExternal = jest.fn();
jest.mock('../renderer/lib/openExternal', () => ({ openExternal: (...args: unknown[]) => openExternal(...args) }));

function renderList(agent: 'claude' | 'codex', accounts: FleetAccountView[] = [], claudePending: { expiresAt: string; newAccount?: boolean; accountId?: string } | null = null) {
  return render(<FleetAccountsList agent={agent} workspaceId="ws1" accounts={accounts} activeId={null}
    switchAtPercent={95} onChanged={onChanged} claudePending={claudePending} />);
}

beforeEach(() => {
  onChanged.mockResolvedValue(undefined);
  openExternal.mockResolvedValue(undefined);
  cancelClaudeSignIn.mockResolvedValue(undefined);
  (window as unknown as { electron: unknown }).electron = { codex: { signIn: codexSignIn } };
});
afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it('tracks the Codex one-click sign-in start, failure and success', async () => {
  codexSignIn.mockRejectedValueOnce(new Error('user closed the window'));
  renderList('codex');
  fireEvent.click(screen.getByRole('button', { name: 'Connect Codex' }));
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByText('user closed the window')).toBeInTheDocument();
  expect(trackEvent).toHaveBeenCalledWith('cloud_provider_signin_started', { provider: 'selfhosted', agent: 'codex', method: 'codex_oauth' });
  expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connect_failed', {
    provider: 'selfhosted', agent: 'codex', stage: 'start', error: 'user closed the window', error_code: null,
  });

  codexSignIn.mockResolvedValueOnce({ accessToken: 'a', refreshToken: 'r' });
  saveConfig.mockResolvedValueOnce({ connected: true });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await waitFor(() => expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connected', { provider: 'selfhosted', agent: 'codex' }));
});

it('reports a Codex save failure at the save stage', async () => {
  codexSignIn.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
  saveConfig.mockRejectedValue(new Error('save refused'));
  renderList('codex');
  fireEvent.click(screen.getByRole('button', { name: 'Connect Codex' }));
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByText('save refused');
  expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connect_failed', expect.objectContaining({ stage: 'save', error: 'save refused' }));
});

it('tracks the Claude sign-in start and a failed start', async () => {
  startClaudeSignIn.mockRejectedValue(new Error('backend said no'));
  renderList('claude');
  fireEvent.click(screen.getByRole('button', { name: 'Connect Claude' }));
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByText('backend said no');
  expect(trackEvent).toHaveBeenCalledWith('cloud_provider_signin_started', { provider: 'selfhosted', agent: 'claude', method: 'claude_oauth' });
  expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connect_failed', {
    provider: 'selfhosted', agent: 'claude', stage: 'start', error: 'backend said no', error_code: null,
  });
});

it('reports a failed Claude finish and a connected account once', async () => {
  startClaudeSignIn.mockResolvedValue({ url: 'https://claude.ai/x' });
  completeClaudeSignIn.mockRejectedValueOnce(new Error('bad code')).mockResolvedValueOnce({ connected: true });
  renderList('claude');
  fireEvent.click(screen.getByRole('button', { name: 'Connect Claude' }));
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  fireEvent.change(await screen.findByLabelText('Code from Anthropic'), { target: { value: 'abc' } });
  fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
  await screen.findByText('bad code');
  expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connect_failed', expect.objectContaining({ stage: 'finish' }));

  fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  expect((trackEvent as jest.Mock).mock.calls.filter(([name]) => name === 'cloud_provider_connected')).toHaveLength(1);
});

it.each([
  ['claude', 'Claude API key', 'claude_api_key'],
  ['codex', 'Codex API key', 'codex_api_key'],
] as const)('tracks the %s API key save failure', async (agent, label, method) => {
  add.mockRejectedValue(new Error('x'.repeat(300)));
  renderList(agent);
  fireEvent.click(screen.getByRole('button', { name: `Connect ${agent === 'claude' ? 'Claude' : 'Codex'}` }));
  fireEvent.click(screen.getByRole('button', { name: 'Paste an API key' }));
  fireEvent.change(screen.getByLabelText(label), { target: { value: 'sk-x' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add account' }));
  await waitFor(() => expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connect_failed', {
    provider: 'selfhosted', agent, stage: 'save', error: 'x'.repeat(200), error_code: null,
  }));
  expect(trackEvent).toHaveBeenCalledWith('cloud_provider_signin_started', { provider: 'selfhosted', agent, method });
});

describe('abandoned sign-in in the accounts list', () => {
  const abandoned = () => (trackEvent as jest.Mock).mock.calls.filter(([name]) => name === 'cloud_provider_signin_abandoned');

  async function awaitCode() {
    startClaudeSignIn.mockResolvedValue({ url: 'https://claude.ai/x', signInId: 'sid-1' });
    renderList('claude');
    fireEvent.click(screen.getByRole('button', { name: 'Connect Claude' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByLabelText('Code from Anthropic');
  }

  it('fires once with via cancel', async () => {
    await awaitCode();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    cleanup();
    expect(abandoned()).toHaveLength(1);
    expect(abandoned()[0][1]).toEqual({
      provider: 'selfhosted', agent: 'claude', method: 'claude_oauth', via: 'cancel', elapsed_ms: expect.any(Number),
      was_hidden: false, hidden_ms: 0, tab_opened: true, resumed: false,
    });
    expect(cancelClaudeSignIn).toHaveBeenCalledWith('ws1', 'sid-1');
  });

  it('fires via unmounted on unmount while awaiting the code', async () => {
    await awaitCode();
    cleanup();
    expect(abandoned()).toHaveLength(1);
    expect(abandoned()[0][1]).toMatchObject({ via: 'unmounted' });
  });

  it('does not fire after connected', async () => {
    completeClaudeSignIn.mockResolvedValue({ connected: true });
    await awaitCode();
    fireEvent.change(screen.getByLabelText('Code from Anthropic'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
    await waitFor(() => expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connected', expect.anything()));
    cleanup();
    expect(abandoned()).toHaveLength(0);
  });

  it('sends the API error code on failure and does not fire', async () => {
    completeClaudeSignIn.mockRejectedValue(Object.assign(new ApiError('expired', 400), { code: 'signin_expired' }));
    await awaitCode();
    fireEvent.change(screen.getByLabelText('Code from Anthropic'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
    await screen.findByText('expired');
    cleanup();
    expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connect_failed', expect.objectContaining({ stage: 'finish', error_code: 'signin_expired' }));
    expect(abandoned()).toHaveLength(0);
  });

  it('reports a Codex timeout as abandoned via timeout', async () => {
    codexSignIn.mockRejectedValue(new Error('Timed out waiting for the ChatGPT sign-in to finish.'));
    renderList('codex');
    fireEvent.click(screen.getByRole('button', { name: 'Connect Codex' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(abandoned()).toHaveLength(1));
    expect(abandoned()[0][1]).toMatchObject({ method: 'codex_oauth', via: 'timeout' });
    expect(trackEvent).not.toHaveBeenCalledWith('cloud_provider_connect_failed', expect.anything());
  });
});

describe('a Claude sign-in the server still holds', () => {
  const PENDING = { expiresAt: '2099-01-01T00:00:00.000Z', newAccount: true, signInId: 'sid-p' };

  it('opens on the code step with the instructions', () => {
    renderList('claude', [], PENDING);
    expect(screen.getByLabelText('Code from Anthropic')).toBeInTheDocument();
    expect(screen.getByText('Approve Talyn on the Claude page in your browser.')).toBeInTheDocument();
    expect(screen.getByText('Copy the code that Anthropic shows you.')).toBeInTheDocument();
    expect(screen.getByText('Paste the code here and select Finish sign-in.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Claude' })).toBeNull();
  });

  it('finishes with a pasted address and the new-account target', async () => {
    completeClaudeSignIn.mockResolvedValue({ connected: true });
    renderList('claude', [], PENDING);
    fireEvent.change(screen.getByLabelText('Code from Anthropic'), { target: { value: 'https://x.test/cb?code=abc&state=def' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
    await waitFor(() => expect(completeClaudeSignIn).toHaveBeenCalledWith('ws1', 'https://x.test/cb?code=abc&state=def', { newAccount: true }));
  });

  it.each([
    ['asks the server for the live page when it has no URL', null, 1],
    ['uses the URL it already opened', 'https://claude.ai/first', 0],
  ])('opens the sign-in page again: %s', async (_name, knownUrl, pendingCalls) => {
    claudeSignInPending.mockResolvedValue({ url: 'https://claude.ai/live', expiresAt: PENDING.expiresAt });
    if (knownUrl) {
      startClaudeSignIn.mockResolvedValue({ url: knownUrl });
      renderList('claude');
      fireEvent.click(screen.getByRole('button', { name: 'Connect Claude' }));
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      await screen.findByLabelText('Code from Anthropic');
      openExternal.mockClear();
    } else {
      renderList('claude', [], PENDING);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Open the sign-in page again' }));
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith(knownUrl ?? 'https://claude.ai/live'));
    expect(claudeSignInPending).toHaveBeenCalledTimes(pendingCalls);
  });

  it('cancels on the server and hides the step', async () => {
    renderList('claude', [], PENDING);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(cancelClaudeSignIn).toHaveBeenCalledWith('ws1', 'sid-p'));
    await waitFor(() => expect(screen.queryByLabelText('Code from Anthropic')).toBeNull());
  });

  it('restarts after a failed finish', async () => {
    completeClaudeSignIn.mockRejectedValue(new Error('different sign-in'));
    startClaudeSignIn.mockResolvedValue({ url: 'https://claude.ai/new' });
    renderList('claude', [], PENDING);
    fireEvent.change(screen.getByLabelText('Code from Anthropic'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start over' }));
    await waitFor(() => expect(startClaudeSignIn).toHaveBeenCalledWith('ws1', { newAccount: true, restart: true }));
  });

  it('fills the code from the clipboard', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: async () => ' abc#def ' } });
    renderList('claude', [], PENDING);
    fireEvent.click(screen.getByRole('button', { name: 'Paste' }));
    await waitFor(() => expect(screen.getByLabelText('Code from Anthropic')).toHaveValue('abc#def'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  });
});
