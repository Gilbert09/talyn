import type { FleetAccountView, FleetAccountsResponse } from '@talyn/shared';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { AgentsScreen } from '../features/agents/AgentsScreen';
import { ConnectAgentPanel } from '../features/agents/connect/ConnectAgentSheet';

const mockStart = jest.fn();
const mockStatus = jest.fn();
const mockComplete = jest.fn();
const mockCancel = jest.fn();
const mockAdd = jest.fn();
const mockOpen = jest.fn();
const mockLoad = jest.fn(async () => undefined);
const mockRefresh = jest.fn(async () => undefined);
let mockEnabled = true;
let mockAccounts: FleetAccountsResponse = { accounts: [], switchAtPercent: 90,
  active: { claude: null, codex: null, antigravity: null } };

jest.mock('@talyn/client/native', () => ({
  ...jest.requireActual('@talyn/client/native'),
  cloudProviders: {
    antigravitySignInStatus: (...args: unknown[]) => mockStatus(...args),
    startAntigravitySignIn: (...args: unknown[]) => mockStart(...args),
    completeAntigravitySignIn: (...args: unknown[]) => mockComplete(...args),
    cancelAntigravitySignIn: (...args: unknown[]) => mockCancel(...args),
    fleetAccounts: { list: jest.fn(), add: (...args: unknown[]) => mockAdd(...args), rename: jest.fn() },
  },
}));
jest.mock('expo-web-browser', () => ({ openBrowserAsync: (...args: unknown[]) => mockOpen(...args) }));
jest.mock('../lib/features', () => ({ useFeatures: () => ({ antigravity: mockEnabled }) }));
jest.mock('../auth/AuthProvider', () => ({
  useMobileRuntime: () => ({ workflow: { load: mockLoad } }),
  useWorkspace: () => ({ selected: 'workspace' }),
  useNetwork: () => 'online',
}));
jest.mock('../workflow/hooks', () => ({ useResource: (key: string) => ({ status: 'ready',
  data: key === 'providers' ? [{ type: 'selfhosted', displayName: 'Talyn Fleet', connectedAgents: [], reauthAgents: [] }] : { id: 'workspace', settings: {} },
  refresh: mockRefresh }) }));
jest.mock('../features/more/useRemote', () => ({ useRemote: () => ({ data: mockAccounts, status: 'ready', refresh: mockRefresh, refreshing: false }) }));
jest.mock('../features/more/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => children,
  Fact: () => null, Loading: () => null, WebRow: () => null,
}));
jest.mock('expo-router', () => ({ Link: ({ children }: { children: React.ReactNode }) => children }));

const account = (id: string, kind: FleetAccountView['kind'], needsReauth = false): FleetAccountView => ({
  id, agent: 'antigravity', kind, label: id, priority: id === 'Subscription' ? 0 : 1,
  needsReauth, held: null, usage: null, over: false,
});

beforeEach(() => {
  jest.clearAllMocks(); mockEnabled = true;
  mockAccounts = { accounts: [], switchAtPercent: 90, active: { claude: null, codex: null, antigravity: null } };
  mockStart.mockResolvedValue({ loginId: 'login', stage: 'starting_box' });
  mockStatus.mockResolvedValue({ stage: 'ready', url: 'https://accounts.google.com/test', startedAt: Date.now() });
  mockComplete.mockImplementation(async () => {
    mockStatus.mockResolvedValue({ stage: 'connected', accountId: 'account', startedAt: Date.now() });
    return { stage: 'saving' };
  });
  mockCancel.mockResolvedValue(undefined); mockAdd.mockResolvedValue(account('account', 'gemini_key'));
  mockOpen.mockResolvedValue(undefined);
});

describe('Google Antigravity on mobile', () => {
  it.each([
    ['starting_box', 'Starting a secure sandbox…'],
    ['starting_cli', 'Starting the Antigravity CLI…'],
    ['waiting_for_url', 'Waiting for the sign-in link…'],
    ['saving', 'Saving your sign-in…'],
  ])('shows %s and cancels the login', async (stage, label) => {
    mockStatus.mockResolvedValue({ stage, startedAt: Date.now() - 5000 });
    await render(<ConnectAgentPanel agent="antigravity" add onConnected={jest.fn()} />);
    await act(async () => { fireEvent.press(screen.getByText('Sign in with Google (subscription)')); });
    expect(mockStart).toHaveBeenCalledWith('workspace', undefined);
    expect(await screen.findByText(new RegExp(label))).toBeTruthy();
    expect(screen.getByText(/[5-9]s/)).toBeTruthy();
    await act(async () => { fireEvent.press(screen.getByText('Cancel')); });
    expect(mockCancel).toHaveBeenCalledWith('workspace', 'login');
  });

  it('polls until ready', async () => {
    mockStatus.mockResolvedValueOnce({ stage: 'starting_box', startedAt: Date.now() });
    await render(<ConnectAgentPanel agent="antigravity" add onConnected={jest.fn()} />);
    await act(async () => { fireEvent.press(screen.getByText('Sign in with Google (subscription)')); });
    expect(mockStart).toHaveBeenCalledWith('workspace', undefined);
    expect(await screen.findByText(/Starting a secure sandbox/)).toBeTruthy();
    expect(await screen.findByLabelText('Code from Google', {}, { timeout: 3000 })).toBeTruthy();
  });

  it('shows a background failure', async () => {
    mockStatus.mockResolvedValue({ stage: 'failed', error: 'The sandbox could not start.', startedAt: Date.now() });
    await render(<ConnectAgentPanel agent="antigravity" add onConnected={jest.fn()} />);
    await act(async () => { fireEvent.press(screen.getByText('Sign in with Google (subscription)')); });
    expect(mockStart).toHaveBeenCalledWith('workspace', undefined);
    expect(await screen.findByText('The sandbox could not start.')).toBeTruthy();
  });

  it('shows the section and both account kinds with reconnect state', async () => {
    mockAccounts.accounts = [account('Subscription', 'antigravity_login', true), account('Key', 'gemini_key')];
    mockAccounts.active.antigravity = 'Subscription';
    await render(<AgentsScreen />);
    expect(screen.getByText('Google Antigravity')).toBeTruthy();
    expect(screen.getByText('Subscription')).toBeTruthy();
    expect(screen.getByText(/Google Antigravity subscription/)).toBeTruthy();
    expect(screen.getByText('Key')).toBeTruthy();
    expect(screen.getByText('Gemini API key')).toBeTruthy();
    expect(screen.getByText('Reconnect needed')).toBeTruthy();
    expect(screen.getByText('Add another Google Antigravity account')).toBeTruthy();
  });

  it('shows subscription quota and offers a refresh in the account menu', async () => {
    mockAccounts.accounts = [{
      ...account('Subscription', 'antigravity_login'),
      usage: { fetchedAt: new Date().toISOString(), windows: [
        { key: 'gemini:weekly', label: 'Gemini Models · Weekly', usedPercent: 75, resetsAt: null },
        { key: 'gemini:5h', label: 'Gemini Models · 5-hour', usedPercent: 25, resetsAt: null },
      ] },
    }];
    await render(<AgentsScreen />);
    expect(screen.getByText(/Gemini Models · Weekly 75%/)).toBeTruthy();
    await act(async () => { fireEvent.press(screen.getByLabelText('Subscription, Connected')); });
    expect(screen.getByText('Refresh usage')).toBeTruthy();
    expect(screen.getByText(/Gemini Models · 5-hour 25%/)).toBeTruthy();
  });

  it('shows both methods in the add flow', async () => {
    await render(<ConnectAgentPanel agent="antigravity" add onConnected={jest.fn()} />);
    expect(screen.getByText('Sign in with Google (subscription)')).toBeTruthy();
    expect(screen.getByText('Use a Gemini API key')).toBeTruthy();
    expect(screen.queryByLabelText('Gemini API key')).toBeNull();
  });

  it('opens both methods from the account list', async () => {
    await render(<AgentsScreen />);
    await act(async () => { fireEvent.press(screen.getByText('Add Google Antigravity account')); });
    expect(screen.getByText('Sign in with Google (subscription)')).toBeTruthy();
    expect(screen.getByText('Use a Gemini API key')).toBeTruthy();
  });

  it('shows the URL and finishes with the pasted code', async () => {
    const connected = jest.fn();
    await render(<ConnectAgentPanel agent="antigravity" add onConnected={jest.fn()} onAdded={connected} />);
    await act(async () => { fireEvent.press(screen.getByText('Sign in with Google (subscription)')); });
    expect(mockStart).toHaveBeenCalledWith('workspace', undefined);
    expect(await screen.findByText('https://accounts.google.com/test')).toBeTruthy();
    await act(async () => { fireEvent.changeText(screen.getByLabelText('Code from Google'), 'manual-code'); });
    await act(async () => { fireEvent.press(screen.getByText('Finish sign-in')); });
    await waitFor(() => expect(mockComplete).toHaveBeenCalledWith('workspace', 'login', 'manual-code'));
    expect(mockOpen).toHaveBeenCalledWith('https://accounts.google.com/test');
    await waitFor(() => expect(connected).toHaveBeenCalled());
  });

  it('connects a Gemini API key', async () => {
    await render(<ConnectAgentPanel agent="antigravity" add onConnected={jest.fn()} />);
    await act(async () => { fireEvent.press(screen.getByText('Use a Gemini API key')); });
    await act(async () => { fireEvent.changeText(screen.getByLabelText('Gemini API key'), ' gemini-key '); });
    await act(async () => { fireEvent.press(screen.getByText('Connect Gemini API key')); });
    await waitFor(() => expect(mockAdd).toHaveBeenCalledWith('workspace', 'antigravity', 'gemini_key', 'gemini-key'));
  });

  it('shows a sign-in error inside the flow', async () => {
    mockStart.mockRejectedValueOnce(new Error('Could not start sign-in'));
    await render(<ConnectAgentPanel agent="antigravity" add onConnected={jest.fn()} />);
    await act(async () => { fireEvent.press(screen.getByText('Sign in with Google (subscription)')); });
    expect(mockStart).toHaveBeenCalledWith('workspace', undefined);
    expect(await screen.findByText('Could not start sign-in')).toBeTruthy();
    expect(screen.getByText('Try again')).toBeTruthy();
    await act(async () => { fireEvent.press(screen.getByText('Try again')); });
    expect(mockStart).toHaveBeenCalledTimes(2);
    expect(await screen.findByLabelText('Code from Google')).toBeTruthy();
    expect(screen.getByText('Back')).toBeTruthy();
  });

  it('starts once when the add flow rerenders', async () => {
    const connected = jest.fn();
    const view = await render(<ConnectAgentPanel agent="antigravity" add onConnected={connected} />);
    await act(async () => { fireEvent.press(screen.getByText('Sign in with Google (subscription)')); });
    await screen.findByLabelText('Code from Google');
    view.rerender(<ConnectAgentPanel agent="antigravity" add onConnected={connected} />);
    expect(mockStart).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Sign in to Google Antigravity')).toBeNull();
  });

  it('keeps the reconnect button for an existing account', async () => {
    mockAccounts.accounts = [account('Subscription', 'antigravity_login', true)];
    await render(<ConnectAgentPanel agent="antigravity" accountId="Subscription" onConnected={jest.fn()} />);
    expect(screen.getByText('Reconnect Antigravity')).toBeTruthy();
    expect(mockStart).not.toHaveBeenCalled();
    await act(async () => { fireEvent.press(screen.getByText('Reconnect Antigravity')); });
    expect(mockStart).toHaveBeenCalledWith('workspace', 'Subscription');
    expect(await screen.findByLabelText('Code from Google')).toBeTruthy();
  });

  it('hides the section and flow when the flag is off', async () => {
    mockEnabled = false;
    mockAccounts.accounts = [account('Subscription', 'antigravity_login')];
    await render(<AgentsScreen />);
    expect(screen.queryByText('Google Antigravity')).toBeNull();
    expect(screen.queryByText('Subscription')).toBeNull();
    expect(screen.queryByText('Add Google Antigravity account')).toBeNull();
  });
});
