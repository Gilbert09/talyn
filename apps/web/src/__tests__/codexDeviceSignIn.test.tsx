import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { CodexDeviceSignIn } from '@talyn/shared';

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  poll: vi.fn(),
  cancel: vi.fn(),
  onConnected: vi.fn(),
  onCancel: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  ApiError: class extends Error {
    constructor(message: string, readonly status: number, readonly code?: string) {
      super(message);
    }
  },
  api: {
    cloudProviders: {
      startCodexDeviceSignIn: mocks.start,
      pollCodexDeviceSignIn: mocks.poll,
      cancelCodexDeviceSignIn: mocks.cancel,
    },
  },
}));
vi.mock('../lib/analytics', () => ({ trackEvent: vi.fn() }));

const { trackEvent } = await import('../lib/analytics');
const { ApiError } = await import('../lib/api');
const { CodexDeviceSignInStep, codexPendingFor } = await import('../components/settings/CodexConnect');

const SESSION: CodexDeviceSignIn = {
  pollId: 'p1',
  userCode: 'ABCD-EFGH',
  verificationUrl: 'https://auth.openai.com/codex/device',
  intervalSec: 5,
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
};

function renderStep(props: Partial<Parameters<typeof CodexDeviceSignInStep>[0]> = {}) {
  return render(<CodexDeviceSignInStep workspaceId="ws1" onConnected={mocks.onConnected} onCancel={mocks.onCancel} {...props} />);
}

const focusPage = () => window.dispatchEvent(new Event('focus'));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.start.mockResolvedValue({ ...SESSION, reused: false });
  mocks.poll.mockResolvedValue({ status: 'pending' });
  mocks.cancel.mockResolvedValue(undefined);
  mocks.onConnected.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('ChatGPT device sign-in', () => {
  it('shows the code, the ChatGPT link and the safety lines', async () => {
    renderStep({ newAccount: true });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }));
    expect((await screen.findByLabelText('ChatGPT sign-in code')).textContent).toBe('ABCD-EFGH');
    expect(mocks.start).toHaveBeenCalledWith('ws1', { newAccount: true });
    const link = screen.getByRole('link', { name: 'Open ChatGPT' });
    expect(link.getAttribute('href')).toBe(SESSION.verificationUrl);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(screen.getByText('Only enter this code on auth.openai.com. Never share it.')).toBeTruthy();
    expect(screen.getByText(/turn on device code login in ChatGPT settings/)).toBeTruthy();
    expect(screen.getByRole('timer').textContent).toMatch(/Code expires in 1[45]:\d\d/);
    expect(trackEvent).toHaveBeenCalledWith('cloud_provider_signin_started', { provider: 'selfhosted', agent: 'codex', method: 'codex_device' });
  });

  it('copies the code', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderStep();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('ABCD-EFGH'));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy();
  });

  it('polls when the page gets focus and finishes on complete', async () => {
    renderStep({ accountId: 'acc1' });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }));
    await screen.findByLabelText('ChatGPT sign-in code');
    expect(mocks.start).toHaveBeenCalledWith('ws1', { accountId: 'acc1' });
    focusPage();
    await waitFor(() => expect(mocks.poll).toHaveBeenCalledWith('ws1', 'p1'));
    expect(mocks.onConnected).not.toHaveBeenCalled();
    mocks.poll.mockResolvedValue({ status: 'complete', accountId: 'acc1' });
    focusPage();
    await waitFor(() => expect(mocks.onConnected).toHaveBeenCalledWith('acc1'));
    expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connected', { provider: 'selfhosted', agent: 'codex' });
  });

  it('polls at the interval OpenAI asked for', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.start.mockResolvedValue({ ...SESSION, intervalSec: 2, reused: false });
      renderStep();
      fireEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }));
      await screen.findByLabelText('ChatGPT sign-in code');
      expect(mocks.poll).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.poll).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['expired', { status: 'expired' }, 'The code expired.'],
    ['denied', { status: 'denied', error: 'The sign-in was declined on ChatGPT.' }, 'The sign-in was declined on ChatGPT.'],
    ['failed', { status: 'failed', error: 'OpenAI token request failed' }, 'OpenAI token request failed'],
  ])('offers Try again when the sign-in is %s', async (_name, result, text) => {
    renderStep();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }));
    await screen.findByLabelText('ChatGPT sign-in code');
    mocks.poll.mockResolvedValue(result);
    focusPage();
    expect((await screen.findByRole('alert')).textContent).toBe(text);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(mocks.start).toHaveBeenLastCalledWith('ws1', { restart: true }));
    expect(mocks.onConnected).not.toHaveBeenCalled();
  });

  it('shows the server message when device sign-in is off', async () => {
    mocks.start.mockRejectedValue(new ApiError('Device code sign-in is off for this ChatGPT account.', 409, 'codex_device_auth_disabled'));
    renderStep();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Device code sign-in is off/);
    expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connect_failed', expect.objectContaining({ stage: 'start', error_code: 'codex_device_auth_disabled' }));
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('resumes a live sign-in without starting a new one', async () => {
    renderStep({ pending: SESSION });
    expect((await screen.findByLabelText('ChatGPT sign-in code')).textContent).toBe('ABCD-EFGH');
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('cancel clears the sign-in on the server and abandons the funnel', async () => {
    renderStep({ pending: SESSION });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(mocks.cancel).toHaveBeenCalledWith('ws1', 'p1');
    expect(mocks.onCancel).toHaveBeenCalled();
    expect(screen.queryByLabelText('ChatGPT sign-in code')).toBeNull();
    expect(trackEvent).toHaveBeenCalledWith('cloud_provider_signin_abandoned', expect.objectContaining({ method: 'codex_device', via: 'cancel', resumed: true }));
  });

  it('polls at the slower interval when OpenAI asks it to slow down', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.start.mockResolvedValue({ ...SESSION, intervalSec: 2, reused: false });
      mocks.poll.mockResolvedValueOnce({ status: 'pending', intervalSec: 7 });
      renderStep();
      fireEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }));
      await screen.findByLabelText('ChatGPT sign-in code');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(mocks.poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(mocks.poll).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops the code when the workspace changes', async () => {
    const view = renderStep({ pending: SESSION });
    expect(await screen.findByLabelText('ChatGPT sign-in code')).toBeTruthy();
    view.rerender(<CodexDeviceSignInStep workspaceId="ws2" onConnected={mocks.onConnected} onCancel={mocks.onCancel} />);
    expect(screen.queryByLabelText('ChatGPT sign-in code')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in with ChatGPT' })).toBeTruthy();
    focusPage();
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.poll).not.toHaveBeenCalled();
  });

  it('starts by itself when asked to', async () => {
    renderStep({ autoStart: true, accountId: 'acc1' });
    await screen.findByLabelText('ChatGPT sign-in code');
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });
});

describe('codexPendingFor', () => {
  const later = new Date(Date.now() + 60_000).toISOString();
  it.each([
    ['a new-account sign-in for the list', { ...SESSION, expiresAt: later }, undefined, true],
    ['a reconnect for this account', { ...SESSION, accountId: 'a', expiresAt: later }, 'a', true],
    ['a reconnect for another account', { ...SESSION, accountId: 'b', expiresAt: later }, 'a', false],
    ['a reconnect seen by the list', { ...SESSION, accountId: 'a', expiresAt: later }, undefined, false],
    ['an expired sign-in', { ...SESSION, expiresAt: new Date(0).toISOString() }, undefined, false],
    ['nothing', null, undefined, false],
  ])('%s', (_name, pending, accountId, matches) => {
    expect(codexPendingFor(pending as CodexDeviceSignIn | null, accountId) !== null).toBe(matches);
  });
});
