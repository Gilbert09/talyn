import type { FleetAccountsResponse } from '@talyn/shared';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';

import { trackEvent } from '../lib/analytics';
import { ConnectAgentPanel } from '../features/agents/connect/ConnectAgentSheet';
import { fixture } from './workflowFixtures';

const mockFeatures = { antigravity: false };
jest.mock('../lib/features', () => ({ useFeatures: () => mockFeatures }));
const mockLifecycle = fixture().lifecycle;
const mockLoad = jest.fn(async (_entity: string) => undefined);
const mockStart = jest.fn();
const mockComplete = jest.fn();
const mockPending = jest.fn();
const mockList = jest.fn();
const mockAdd = jest.fn();
const mockRename = jest.fn();
const mockCodexStart = jest.fn();
const mockCodexPoll = jest.fn();
const mockCodexCancel = jest.fn();
jest.mock('@talyn/client/native', () => ({
  ...jest.requireActual('@talyn/client/native'),
  cloudProviders: {
    startClaudeSignIn: (...args: unknown[]) => mockStart(...args),
    completeClaudeSignIn: (...args: unknown[]) => mockComplete(...args),
    claudeSignInPending: (...args: unknown[]) => mockPending(...args),
    startCodexDeviceSignIn: (...args: unknown[]) => mockCodexStart(...args),
    pollCodexDeviceSignIn: (...args: unknown[]) => mockCodexPoll(...args),
    cancelCodexDeviceSignIn: (...args: unknown[]) => mockCodexCancel(...args),
    fleetAccounts: {
      list: (...args: unknown[]) => mockList(...args),
      add: (...args: unknown[]) => mockAdd(...args),
      rename: (...args: unknown[]) => mockRename(...args),
    },
  },
}));
jest.mock('../auth/AuthProvider', () => ({
  useMobileRuntime: () => ({ workflow: { load: mockLoad }, lifecycle: mockLifecycle }),
  useWorkspace: () => ({ status: 'ready', selected: 'one' }),
}));
jest.mock('../workflow/hooks', () => ({
  useResource: () => ({ status: 'ready', data: [{ type: 'selfhosted', connectedAgents: [], reauthAgents: [] }], refresh: jest.fn() }),
}));
jest.mock('../lib/analytics', () => ({ trackEvent: jest.fn() }));
jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn(async () => ({ type: 'dismiss' })) }));
jest.mock('expo-clipboard', () => ({
  hasStringAsync: jest.fn(async () => true), getStringAsync: jest.fn(async () => ''), setStringAsync: jest.fn(async () => true),
}));

const CODE = `AbCdEf0123456789_-xyz#${'a'.repeat(32)}`;
const DEVICE = {
  pollId: 'poll-1', userCode: 'ABCD-EFGH', verificationUrl: 'https://auth.openai.com/codex/device', intervalSec: 5,
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
};
const accounts = (list: FleetAccountsResponse['accounts'] = []): FleetAccountsResponse => ({ accounts: list, switchAtPercent: 90, active: { claude: null, codex: null, antigravity: null } });
const clipboard = Clipboard as jest.Mocked<typeof Clipboard>;
const browser = WebBrowser as jest.Mocked<typeof WebBrowser>;

beforeEach(() => {
  mockFeatures.antigravity = false;
  (trackEvent as jest.Mock).mockClear();
  mockList.mockResolvedValue(accounts());
  mockStart.mockResolvedValue({ url: 'https://claude.com/cai/oauth/authorize?x=1' });
  mockComplete.mockResolvedValue({ connected: true });
  mockCodexStart.mockResolvedValue({ ...DEVICE, reused: false });
  mockCodexPoll.mockResolvedValue({ status: 'pending' });
  mockCodexCancel.mockResolvedValue(undefined);
  clipboard.hasStringAsync.mockResolvedValue(true);
  clipboard.getStringAsync.mockResolvedValue('');
});

async function startSignIn() {
  await screen.findByText('Sign in with Claude');
  await act(async () => { fireEvent.press(screen.getByLabelText('Sign in with Claude')); });
  await screen.findByLabelText('Code from Anthropic');
}

describe('Claude sign-in', () => {
  it('opens Anthropic, fills a copied code and finishes the sign-in', async () => {
    clipboard.getStringAsync.mockResolvedValue(`  ${CODE}\n`);
    const onConnected = jest.fn();
    await render(<ConnectAgentPanel agent="claude" onConnected={onConnected} />);
    await startSignIn();
    expect(mockStart).toHaveBeenCalledWith('one', { newAccount: true });
    expect(browser.openBrowserAsync).toHaveBeenCalledWith('https://claude.com/cai/oauth/authorize?x=1');
    await waitFor(() => expect(screen.getByLabelText('Code from Anthropic').props.value).toBe(CODE));
    await act(async () => { fireEvent.press(screen.getByLabelText('Finish sign-in')); });
    expect(mockComplete).toHaveBeenCalledWith('one', CODE, { newAccount: true });
    await waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    expect(mockLoad.mock.calls.map(([entity]) => entity)).toEqual(expect.arrayContaining(['providers', 'readiness']));
  });

  it('leaves the field empty when the clipboard holds something else', async () => {
    clipboard.getStringAsync.mockResolvedValue('my bank password');
    await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    await startSignIn();
    await waitFor(() => expect(clipboard.getStringAsync).toHaveBeenCalled());
    expect(screen.getByLabelText('Code from Anthropic').props.value).toBe('');
    expect(screen.getByLabelText('Finish sign-in').props.accessibilityState.disabled).toBe(true);
  });

  it('pastes on request and shows the server’s refusal as it is', async () => {
    mockComplete.mockRejectedValue(Object.assign(new Error('This Claude account has no subscription that can run a model.'), { status: 400 }));
    const onConnected = jest.fn();
    await render(<ConnectAgentPanel agent="claude" onConnected={onConnected} />);
    clipboard.hasStringAsync.mockResolvedValue(false);
    await startSignIn();
    clipboard.getStringAsync.mockResolvedValue('typed-code#state');
    await act(async () => { fireEvent.press(screen.getByLabelText('Paste')); });
    expect(screen.getByLabelText('Code from Anthropic').props.value).toBe('typed-code#state');
    await act(async () => { fireEvent.press(screen.getByLabelText('Finish sign-in')); });
    expect(await screen.findByText('This Claude account has no subscription that can run a model.')).toBeTruthy();
    expect(onConnected).not.toHaveBeenCalled();
  });

  it('reconnects the account whose sign-in expired', async () => {
    mockList.mockResolvedValue(accounts([{ id: 'acc-1', agent: 'claude', kind: 'claude_oauth', label: 'Work', priority: 0, needsReauth: true,
      held: null, usage: null, over: false }]));
    await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    expect(await screen.findByText(/Anthropic no longer accepts the saved sign-in/)).toBeTruthy();
    await act(async () => { fireEvent.press(screen.getByLabelText('Sign in to Claude again')); });
    expect(mockStart).toHaveBeenCalledWith('one', { accountId: 'acc-1' });
  });

  it('uses the single sign-in on an older backend', async () => {
    mockList.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    await startSignIn();
    expect(mockStart).toHaveBeenCalledWith('one', undefined);
  });

  it('checks an API key before it sends it', async () => {
    mockAdd.mockResolvedValue({});
    const onConnected = jest.fn();
    await render(<ConnectAgentPanel agent="claude" onConnected={onConnected} />);
    await screen.findByText('Sign in with Claude');
    await act(async () => { fireEvent.press(screen.getByLabelText('Use an API key instead')); });
    await act(async () => { fireEvent.changeText(screen.getByLabelText('Anthropic API key'), 'sk-proj-wrong'); });
    await act(async () => { fireEvent.press(screen.getByLabelText('Add key')); });
    expect(screen.getByText(/does not look like a Claude credential/)).toBeTruthy();
    expect(mockAdd).not.toHaveBeenCalled();
    await act(async () => { fireEvent.changeText(screen.getByLabelText('Anthropic API key'), ' sk-ant-api03-good '); });
    await act(async () => { fireEvent.press(screen.getByLabelText('Add key')); });
    expect(mockAdd).toHaveBeenCalledWith('one', 'claude', 'anthropic_key', 'sk-ant-api03-good');
    await waitFor(() => expect(onConnected).toHaveBeenCalled());
  });
});

describe('naming a new account', () => {
  const added = (label: string) => ({ id: 'new', agent: 'claude' as const, kind: 'claude_oauth' as const, label, priority: 1,
    needsReauth: false, held: null, usage: null, over: false });

  async function connectBySignIn(onConnected: jest.Mock) {
    mockComplete.mockResolvedValue({ connected: true, accountId: 'new' });
    await render(<ConnectAgentPanel agent="claude" onConnected={onConnected} />);
    await startSignIn();
    mockList.mockResolvedValue(accounts([added('Claude 2')]));
    await act(async () => { fireEvent.changeText(screen.getByLabelText('Code from Anthropic'), CODE); });
    await act(async () => { fireEvent.press(screen.getByLabelText('Finish sign-in')); });
    return screen.findByLabelText('Account name');
  }

  it('asks for a name after the sign-in, prefilled with the server’s name, and saves a new one', async () => {
    const onConnected = jest.fn();
    const onAdded = jest.fn();
    mockComplete.mockResolvedValue({ connected: true, accountId: 'new' });
    await render(<ConnectAgentPanel agent="claude" onConnected={onConnected} onAdded={onAdded} />);
    await startSignIn();
    mockList.mockResolvedValue(accounts([added('Claude 2')]));
    await act(async () => { fireEvent.changeText(screen.getByLabelText('Code from Anthropic'), CODE); });
    await act(async () => { fireEvent.press(screen.getByLabelText('Finish sign-in')); });
    const field = await screen.findByLabelText('Account name');
    expect(field.props.value).toBe('Claude 2');
    expect(field.props.autoFocus).toBe(true);
    expect(screen.getByText('Connected. Give this account a name, or keep this one.')).toBeTruthy();
    expect(onAdded).toHaveBeenCalledTimes(1);
    expect(onConnected).not.toHaveBeenCalled();
    mockRename.mockResolvedValue(undefined);
    await act(async () => { fireEvent.changeText(field, '  Work  '); });
    await act(async () => { fireEvent.press(screen.getByLabelText('Save')); });
    expect(mockRename).toHaveBeenCalledWith('new', 'Work');
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Skip', async () => { fireEvent.press(screen.getByLabelText('Skip')); }],
    ['Save with the same name', async () => { fireEvent.press(screen.getByLabelText('Save')); }],
  ])('keeps the server’s name on %s', async (_name, press) => {
    const onConnected = jest.fn();
    await connectBySignIn(onConnected);
    await act(press);
    expect(mockRename).not.toHaveBeenCalled();
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it('refuses an empty name and shows a failed rename', async () => {
    const onConnected = jest.fn();
    const field = await connectBySignIn(onConnected);
    await act(async () => { fireEvent.changeText(field, '   '); });
    expect(screen.getByLabelText('Save').props.accessibilityState.disabled).toBe(true);
    await act(async () => { fireEvent(field, 'submitEditing'); });
    expect(screen.getByText('Enter an account name.')).toBeTruthy();
    mockRename.mockRejectedValue(new Error('An account needs a name.'));
    await act(async () => { fireEvent.changeText(field, 'Work'); });
    await act(async () => { fireEvent.press(screen.getByLabelText('Save')); });
    expect(await screen.findByText('An account needs a name.')).toBeTruthy();
    expect(onConnected).not.toHaveBeenCalled();
  });

  it('asks for a name after an API key', async () => {
    mockAdd.mockResolvedValue({ ...added('Claude'), kind: 'anthropic_key' });
    await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    await screen.findByText('Sign in with Claude');
    await act(async () => { fireEvent.press(screen.getByLabelText('Use an API key instead')); });
    await act(async () => { fireEvent.changeText(screen.getByLabelText('Anthropic API key'), 'sk-ant-api03-good'); });
    await act(async () => { fireEvent.press(screen.getByLabelText('Add key')); });
    expect((await screen.findByLabelText('Account name')).props.value).toBe('Claude');
  });

  it('asks for no name after a reconnect', async () => {
    mockList.mockResolvedValue(accounts([{ ...added('Work'), id: 'acc-1', needsReauth: true }]));
    mockComplete.mockResolvedValue({ connected: true, accountId: 'acc-1' });
    const onConnected = jest.fn();
    await render(<ConnectAgentPanel agent="claude" onConnected={onConnected} />);
    await act(async () => { fireEvent.press(await screen.findByLabelText('Sign in to Claude again')); });
    await act(async () => { fireEvent.changeText(await screen.findByLabelText('Code from Anthropic'), CODE); });
    await act(async () => { fireEvent.press(screen.getByLabelText('Finish sign-in')); });
    await waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    expect(screen.queryByLabelText('Account name')).toBeNull();
  });
});

describe('Codex', () => {
  async function startDevice() {
    await act(async () => { fireEvent.press(await screen.findByLabelText('Sign in with ChatGPT')); });
    await screen.findByLabelText('ChatGPT sign-in code');
  }

  it('signs in with a device code and offers an API key second', async () => {
    await render(<ConnectAgentPanel agent="codex" onConnected={jest.fn()} />);
    await startDevice();
    expect(mockCodexStart).toHaveBeenCalledWith('one', { newAccount: true });
    expect(screen.getByLabelText('ChatGPT sign-in code').props.children).toBe('ABCD-EFGH');
    expect(screen.getByText('Only enter this code on auth.openai.com. Never share it.')).toBeTruthy();
    expect(screen.getByText(/turn on device code login in ChatGPT settings/)).toBeTruthy();
    expect(screen.getByText(/Code expires in 1[45]:\d\d/)).toBeTruthy();
    await act(async () => { fireEvent.press(screen.getByLabelText('Open ChatGPT')); });
    expect(browser.openBrowserAsync).toHaveBeenCalledWith('https://auth.openai.com/codex/device');
    await act(async () => { fireEvent.press(screen.getByLabelText('Copy code')); });
    expect(clipboard.setStringAsync).toHaveBeenCalledWith('ABCD-EFGH');
    expect(screen.getByLabelText('No ChatGPT subscription? Use an OpenAI API key')).toBeTruthy();
    expect(screen.queryByText(/codex login/)).toBeNull();
  });

  it('polls at the interval and names the new account when it connects', async () => {
    jest.useFakeTimers();
    try {
      mockCodexPoll.mockResolvedValue({ status: 'complete', accountId: 'acc-new' });
      mockList.mockResolvedValueOnce(accounts()).mockResolvedValue(accounts([{ id: 'acc-new', agent: 'codex', kind: 'codex_oauth', label: 'Codex',
        priority: 1, needsReauth: false, held: null, usage: null, over: false }]));
      await render(<ConnectAgentPanel agent="codex" onConnected={jest.fn()} />);
      await startDevice();
      expect(mockCodexPoll).not.toHaveBeenCalled();
      await act(async () => { jest.advanceTimersByTime(5_000); });
      expect(mockCodexPoll).toHaveBeenCalledWith('one', 'poll-1');
      expect((await screen.findByLabelText('Account name')).props.value).toBe('Codex');
      expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connected', { provider: 'selfhosted', agent: 'codex' });
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['expired', { status: 'expired' }, 'The code expired.'],
    ['denied', { status: 'denied', error: 'The sign-in was declined on ChatGPT.' }, 'The sign-in was declined on ChatGPT.'],
  ])('offers Try again when the sign-in is %s', async (_name, result, text) => {
    jest.useFakeTimers();
    try {
      mockCodexPoll.mockResolvedValue(result);
      await render(<ConnectAgentPanel agent="codex" onConnected={jest.fn()} />);
      await startDevice();
      await act(async () => { jest.advanceTimersByTime(5_000); });
      expect(await screen.findByText(text)).toBeTruthy();
      await act(async () => { fireEvent.press(screen.getByLabelText('Try again')); });
      expect(mockCodexStart).toHaveBeenLastCalledWith('one', { newAccount: true, restart: true });
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows the server message when device sign-in is off', async () => {
    mockCodexStart.mockRejectedValue(Object.assign(new Error('Device code sign-in is off for this ChatGPT account.'), { code: 'codex_device_auth_disabled' }));
    await render(<ConnectAgentPanel agent="codex" onConnected={jest.fn()} />);
    await act(async () => { fireEvent.press(await screen.findByLabelText('Sign in with ChatGPT')); });
    expect(await screen.findByText('Device code sign-in is off for this ChatGPT account.')).toBeTruthy();
    expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connect_failed', expect.objectContaining({ agent: 'codex', stage: 'start', error_code: 'codex_device_auth_disabled' }));
  });

  it('shows the live code again when the sheet opens', async () => {
    mockList.mockResolvedValue({ ...accounts(), codexDevicePending: DEVICE });
    await render(<ConnectAgentPanel agent="codex" onConnected={jest.fn()} />);
    expect((await screen.findByLabelText('ChatGPT sign-in code')).props.children).toBe('ABCD-EFGH');
    expect(mockCodexStart).not.toHaveBeenCalled();
    await act(async () => { fireEvent.press(screen.getByLabelText('Cancel')); });
    expect(mockCodexCancel).toHaveBeenCalledWith('one', 'poll-1');
    expect(screen.getByLabelText('Sign in with ChatGPT')).toBeTruthy();
  });

  it('polls at the slower interval when OpenAI asks it to slow down', async () => {
    jest.useFakeTimers();
    try {
      mockCodexPoll.mockResolvedValueOnce({ status: 'pending', intervalSec: 12 });
      await render(<ConnectAgentPanel agent="codex" onConnected={jest.fn()} />);
      await startDevice();
      await act(async () => { jest.advanceTimersByTime(5_000); });
      expect(mockCodexPoll).toHaveBeenCalledTimes(1);
      await act(async () => { jest.advanceTimersByTime(10_000); });
      expect(mockCodexPoll).toHaveBeenCalledTimes(1);
      await act(async () => { jest.advanceTimersByTime(2_000); });
      expect(mockCodexPoll).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops the code when the workspace changes', async () => {
    mockList.mockImplementation(async (ws: string) => (ws === 'one' ? { ...accounts(), codexDevicePending: DEVICE } : accounts()));
    const view = await render(<ConnectAgentPanel agent="codex" workspaceId="one" onConnected={jest.fn()} />);
    expect(await screen.findByLabelText('ChatGPT sign-in code')).toBeTruthy();
    await view.rerender(<ConnectAgentPanel agent="codex" workspaceId="two" onConnected={jest.fn()} />);
    expect(await screen.findByLabelText('Sign in with ChatGPT')).toBeTruthy();
    expect(screen.queryByLabelText('ChatGPT sign-in code')).toBeNull();
  });

  it('reconnects the account whose sign-in expired', async () => {
    mockList.mockResolvedValue(accounts([{ id: 'acc-1', agent: 'codex', kind: 'codex_oauth', label: 'Work', priority: 0, needsReauth: true,
      held: null, usage: null, over: false }]));
    await render(<ConnectAgentPanel agent="codex" onConnected={jest.fn()} />);
    await act(async () => { fireEvent.press(await screen.findByLabelText('Sign in to ChatGPT again')); });
    expect(mockCodexStart).toHaveBeenCalledWith('one', { accountId: 'acc-1' });
  });

  it('asks which agent when none is given', async () => {
    await render(<ConnectAgentPanel onConnected={jest.fn()} />);
    await act(async () => { fireEvent.press(await screen.findByLabelText('Codex: Not connected')); });
    expect(await screen.findByLabelText('Sign in with ChatGPT')).toBeTruthy();
    await act(async () => { fireEvent.press(screen.getByLabelText('Choose a different agent')); });
    expect(screen.getByLabelText('Claude: Not connected')).toBeTruthy();
  });

  it('offers both API keys when the person has no subscription', async () => {
    const onChoose = jest.fn();
    await render(<ConnectAgentPanel onConnected={jest.fn()} onChoose={onChoose} />);
    await act(async () => { fireEvent.press(await screen.findByLabelText('No subscription? Use an API key')); });
    expect(onChoose).toHaveBeenCalledWith('api_key');
    expect(screen.getByLabelText('Anthropic API key')).toBeTruthy();
    expect(screen.getByLabelText('OpenAI API key')).toBeTruthy();
  });
});

describe('Claude sign-in analytics', () => {
  const abandoned = () => (trackEvent as jest.Mock).mock.calls.filter(([name]) => name === 'cloud_provider_signin_abandoned');

  it('fires abandoned once with via back', async () => {
    const view = await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    await startSignIn();
    await act(async () => { fireEvent.press(screen.getByLabelText('Back')); });
    await view.unmount();
    expect(abandoned()).toHaveLength(1);
    expect(abandoned()[0][1]).toEqual({
      provider: 'selfhosted', agent: 'claude', method: 'claude_oauth', via: 'back', elapsed_ms: expect.any(Number),
      was_hidden: false, hidden_ms: 0, tab_opened: true, resumed: false,
    });
  });

  it('fires via unmounted when unmounted while awaiting the code', async () => {
    const view = await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    await startSignIn();
    await view.unmount();
    expect(abandoned()).toHaveLength(1);
    expect(abandoned()[0][1]).toMatchObject({ via: 'unmounted' });
  });

  it('reports a sign-in page that did not open', async () => {
    browser.openBrowserAsync.mockRejectedValueOnce(new Error('no browser'));
    const view = await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    await startSignIn();
    await view.unmount();
    expect(abandoned()[0][1]).toMatchObject({ tab_opened: false });
  });

  it('does not fire after connected', async () => {
    const onConnected = jest.fn();
    const view = await render(<ConnectAgentPanel agent="claude" onConnected={onConnected} />);
    await startSignIn();
    await act(async () => { fireEvent.changeText(screen.getByLabelText('Code from Anthropic'), CODE); });
    await act(async () => { fireEvent.press(screen.getByLabelText('Finish sign-in')); });
    await waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    await view.unmount();
    expect(abandoned()).toHaveLength(0);
  });

  it('sends the error code on a failed finish and does not fire', async () => {
    mockComplete.mockRejectedValue(Object.assign(new Error('That sign-in expired. Start it again.'), { code: 'signin_expired' }));
    const view = await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    await startSignIn();
    await act(async () => { fireEvent.changeText(screen.getByLabelText('Code from Anthropic'), CODE); });
    await act(async () => { fireEvent.press(screen.getByLabelText('Finish sign-in')); });
    await screen.findByText('That sign-in expired. Start it again.');
    await view.unmount();
    expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connect_failed', expect.objectContaining({
      stage: 'finish', error_code: 'signin_expired',
    }));
    expect(abandoned()).toHaveLength(0);
  });

  it('has a null error code for a plain error', async () => {
    mockStart.mockRejectedValue(new Error('offline'));
    await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    await screen.findByText('Sign in with Claude');
    await act(async () => { fireEvent.press(screen.getByLabelText('Sign in with Claude')); });
    await screen.findByText('offline');
    expect(trackEvent).toHaveBeenCalledWith('cloud_provider_connect_failed', {
      provider: 'selfhosted', agent: 'claude', stage: 'start', error: 'offline', error_code: null,
    });
    expect(abandoned()).toHaveLength(0);
  });
});

it.each([false, true])('gates the Google connect choices: %s', async (enabled) => {
  mockFeatures.antigravity = enabled;
  await render(<ConnectAgentPanel agent="antigravity" onConnected={jest.fn()} />);
  await waitFor(() => expect(Boolean(screen.queryByText('Sign in with Google (subscription)'))).toBe(enabled));
  expect(Boolean(screen.queryByText('Use a Gemini API key'))).toBe(enabled);
});

describe('a Claude sign-in the server still holds', () => {
  const PENDING = { expiresAt: '2099-01-01T00:00:00.000Z', newAccount: true };
  const abandoned = () => (trackEvent as jest.Mock).mock.calls.filter(([name]) => name === 'cloud_provider_signin_abandoned');

  it('opens on the code step with the steps, and finishes with the same target', async () => {
    mockList.mockResolvedValue({ ...accounts(), claudePending: PENDING });
    const onConnected = jest.fn();
    await render(<ConnectAgentPanel agent="claude" onConnected={onConnected} />);
    expect(await screen.findByLabelText('Code from Anthropic')).toBeTruthy();
    expect(screen.getByText('Approve Talyn on the Claude page in the browser.')).toBeTruthy();
    expect(screen.getByText('Copy the code that Anthropic shows you.')).toBeTruthy();
    expect(screen.getByText('Paste the code here and tap Finish sign-in.')).toBeTruthy();
    expect(mockStart).not.toHaveBeenCalled();
    const address = 'https://console.anthropic.com/oauth/code/callback?code=abc&state=def';
    await act(async () => { fireEvent.changeText(screen.getByLabelText('Code from Anthropic'), address); });
    await act(async () => { fireEvent.press(screen.getByLabelText('Finish sign-in')); });
    expect(mockComplete).toHaveBeenCalledWith('one', address, { newAccount: true });
    await waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
  });

  it('does not resume a reconnect of another account', async () => {
    mockList.mockResolvedValue({ ...accounts(), claudePending: { expiresAt: PENDING.expiresAt, accountId: 'other' } });
    await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    expect(await screen.findByText('Sign in with Claude')).toBeTruthy();
    expect(screen.queryByLabelText('Code from Anthropic')).toBeNull();
  });

  it('opens the live sign-in page again from the server', async () => {
    mockList.mockResolvedValue({ ...accounts(), claudePending: PENDING });
    mockPending.mockResolvedValue({ url: 'https://claude.com/cai/oauth/authorize?live=1', expiresAt: PENDING.expiresAt });
    await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    await screen.findByLabelText('Code from Anthropic');
    await act(async () => { fireEvent.press(screen.getByLabelText('Open the sign-in page again')); });
    expect(mockPending).toHaveBeenCalledWith('one');
    expect(browser.openBrowserAsync).toHaveBeenCalledWith('https://claude.com/cai/oauth/authorize?live=1');
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('says when the live sign-in has ended and restarts it', async () => {
    mockList.mockResolvedValue({ ...accounts(), claudePending: PENDING });
    mockPending.mockRejectedValue(Object.assign(new Error('gone'), { status: 404, code: 'signin_not_found' }));
    await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    await screen.findByLabelText('Code from Anthropic');
    await act(async () => { fireEvent.press(screen.getByLabelText('Open the sign-in page again')); });
    expect(await screen.findByText('This sign-in has ended. Tap Start over.')).toBeTruthy();
    await act(async () => { fireEvent.press(screen.getByLabelText('Start over')); });
    expect(mockStart).toHaveBeenCalledWith('one', { newAccount: true, restart: true });
  });

  it('reports a resumed sign-in that is abandoned', async () => {
    mockList.mockResolvedValue({ ...accounts(), claudePending: PENDING });
    const view = await render(<ConnectAgentPanel agent="claude" onConnected={jest.fn()} />);
    await screen.findByLabelText('Code from Anthropic');
    await view.unmount();
    expect(abandoned()[0][1]).toMatchObject({ via: 'unmounted', resumed: true, tab_opened: null });
  });
});
