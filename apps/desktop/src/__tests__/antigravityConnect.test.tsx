import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FleetAccountView } from '@talyn/shared';
import { FleetAccountsList } from '../renderer/components/settings/FleetAccountsList';

const mockApi = ({ start: jest.fn(), status: jest.fn(), complete: jest.fn(), cancel: jest.fn(), add: jest.fn(), open: jest.fn(),
  reorder: jest.fn(), remove: jest.fn(), rename: jest.fn(), enabled: true });
jest.mock('../renderer/stores/workspace', () => ({ useWorkspaceStore: (select: (state: unknown) => unknown) => select({ features: { antigravity: mockApi.enabled } }) }));
jest.mock('../renderer/lib/api', () => ({ ApiError: class extends Error {}, api: { cloudProviders: {
  antigravitySignInStatus: (...args: unknown[]) => mockApi.status(...args),
  startAntigravitySignIn: (...args: unknown[]) => mockApi.start(...args), completeAntigravitySignIn: (...args: unknown[]) => mockApi.complete(...args), cancelAntigravitySignIn: (...args: unknown[]) => mockApi.cancel(...args),
  fleetAccounts: { add: (...args: unknown[]) => mockApi.add(...args), reorder: (...args: unknown[]) => mockApi.reorder(...args), remove: (...args: unknown[]) => mockApi.remove(...args), rename: (...args: unknown[]) => mockApi.rename(...args) },
} } }));
jest.mock('../renderer/lib/openExternal', () => ({ prepareSignInWindow: () => ({ open: mockApi.open, close: () => undefined }) }));
jest.mock('../renderer/lib/analytics', () => ({ trackEvent: jest.fn() }));

const account = (id: string, kind: FleetAccountView['kind'], needsReauth = false): FleetAccountView => ({
  id, agent: 'antigravity', kind, label: id, priority: id === 'Subscription' ? 0 : 1,
  needsReauth, held: null, over: false, usage: null,
});
const changed = jest.fn(async () => undefined);
const renderList = (accounts: FleetAccountView[] = []) => render(<FleetAccountsList agent="antigravity" workspaceId="workspace"
  accounts={accounts} activeId={accounts[0]?.id ?? null} switchAtPercent={90} onChanged={changed} />);
const openFlow = (accounts: FleetAccountView[] = []) => {
  renderList(accounts);
  fireEvent.click(screen.getByRole('button', { name: accounts.length ? 'Add another Google Antigravity account' : 'Add Google Antigravity account' }));
};

beforeEach(() => {
  jest.clearAllMocks(); mockApi.enabled = true;
  mockApi.start.mockResolvedValue({ loginId: 'login', stage: 'starting_box' });
  mockApi.status.mockResolvedValue({ stage: 'ready', url: 'https://accounts.google.com/test', startedAt: Date.now() });
  mockApi.complete.mockImplementation(async () => {
    mockApi.status.mockResolvedValue({ stage: 'connected', accountId: 'account', startedAt: Date.now() });
    return { stage: 'saving' };
  });
  mockApi.cancel.mockResolvedValue(undefined); mockApi.add.mockResolvedValue({ id: 'account' });
  mockApi.reorder.mockResolvedValue(undefined); mockApi.remove.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('Google Antigravity accounts', () => {
  it.each([
    ['starting_box', 'Starting a secure sandbox…'],
    ['starting_cli', 'Starting the Antigravity CLI…'],
    ['waiting_for_url', 'Waiting for the sign-in link…'],
    ['saving', 'Saving your sign-in…'],
  ])('shows the %s stage and elapsed time', async (stage, label) => {
    mockApi.status.mockResolvedValue({ stage, startedAt: Date.now() - 5000 });
    openFlow();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google (subscription)' }));
    expect(mockApi.start).toHaveBeenCalledWith('workspace', undefined);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain(label));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/[5-9]s/));
    expect(screen.getByRole('button', { name: stage === 'saving' ? 'Saving…' : 'Starting…' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);
    await waitFor(() => expect(mockApi.cancel).toHaveBeenCalledWith('workspace', 'login'));
  });

  it('polls a pending stage until the link is ready', async () => {
    mockApi.status.mockResolvedValueOnce({ stage: 'starting_box', startedAt: Date.now() });
    openFlow();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google (subscription)' }));
    expect(mockApi.start).toHaveBeenCalledWith('workspace', undefined);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Starting a secure sandbox…'));
    expect(await screen.findByLabelText('Code from Google', {}, { timeout: 3000 })).toBeTruthy();
    expect(mockApi.status).toHaveBeenCalledWith('workspace', 'login');
  });

  it('shows a background failure inside the flow', async () => {
    mockApi.status.mockResolvedValue({ stage: 'failed', error: 'The sandbox could not start.', startedAt: Date.now() });
    openFlow();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google (subscription)' }));
    expect(mockApi.start).toHaveBeenCalledWith('workspace', undefined);
    expect((await screen.findByRole('alert')).textContent).toContain('The sandbox could not start.');
    expect(screen.getByRole('button', { name: 'Try again' }).hasAttribute('disabled')).toBe(false);
  });

  it('shows the section and both account kinds with account actions', async () => {
    renderList([account('Subscription', 'antigravity_login', true), account('Key', 'gemini_key')]);
    expect(screen.getByText('Google Antigravity')).toBeTruthy();
    const subscription = within(screen.getByTestId('fleet-account-Subscription'));
    expect(subscription.getByText('Google Antigravity subscription')).toBeTruthy();
    expect(subscription.getByText('Reconnect needed')).toBeTruthy();
    expect(subscription.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
    expect(subscription.queryByRole('button', { name: /Refresh/ })).toBeNull();
    expect(subscription.queryByRole('button', { name: 'Usage' })).toBeNull();
    expect(within(screen.getByTestId('fleet-account-Key')).getByText('Gemini API key')).toBeTruthy();
    fireEvent.click(subscription.getByRole('button', { name: 'Move Subscription down' }));
    await waitFor(() => expect(mockApi.reorder).toHaveBeenCalledWith('workspace', 'antigravity', ['Key', 'Subscription']));
    fireEvent.click(within(screen.getByTestId('fleet-account-Key')).getByRole('button', { name: 'Remove Key' }));
    fireEvent.click(within(screen.getByTestId('fleet-account-Key')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mockApi.remove).toHaveBeenCalledWith('Key'));
  });

  it('opens both methods from the add button', () => {
    openFlow();
    expect(screen.getByRole('button', { name: 'Sign in with Google (subscription)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use a Gemini API key' })).toBeTruthy();
    expect(screen.queryByLabelText('Gemini API key')).toBeNull();
  });

  it('shows the URL and submits the pasted code', async () => {
    openFlow();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google (subscription)' }));
    expect(mockApi.start).toHaveBeenCalledWith('workspace', undefined);
    expect(await screen.findByRole('link', { name: 'https://accounts.google.com/test' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Code from Google'), { target: { value: 'code' } });
    expect(mockApi.open).toHaveBeenCalledWith('https://accounts.google.com/test');
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(mockApi.complete).toHaveBeenCalledWith('workspace', 'login', 'code');
  });

  it('connects a Gemini API key', async () => {
    openFlow();
    fireEvent.click(screen.getByRole('button', { name: 'Use a Gemini API key' }));
    fireEvent.change(screen.getByLabelText('Gemini API key'), { target: { value: 'gemini-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect Gemini API key' }));
    await waitFor(() => expect(mockApi.add).toHaveBeenCalledWith('workspace', 'antigravity', 'gemini_key', 'gemini-key'));
  });

  it('shows a start error inside the add flow', async () => {
    mockApi.start.mockRejectedValueOnce(new Error('Could not start sign-in'));
    openFlow();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google (subscription)' }));
    expect(mockApi.start).toHaveBeenCalledWith('workspace', undefined);
    expect((await screen.findByRole('alert')).textContent).toContain('Could not start sign-in');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('link', { name: 'https://accounts.google.com/test' });
    expect(mockApi.start).toHaveBeenCalledTimes(2);
    expect(screen.getAllByRole('button', { name: 'Cancel' }).length).toBeGreaterThan(0);
  });

  it('cancels a pending sign-in when the flow closes', async () => {
    openFlow();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google (subscription)' }));
    expect(mockApi.start).toHaveBeenCalledWith('workspace', undefined);
    await screen.findByLabelText('Code from Google');
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!);
    await waitFor(() => expect(mockApi.cancel).toHaveBeenCalledWith('workspace', 'login'));
  });

  it('reconnects the selected subscription account', async () => {
    renderList([account('Subscription', 'antigravity_login', true)]);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect Antigravity' }));
    expect(await screen.findByLabelText('Code from Google')).toBeTruthy();
    expect(mockApi.start).toHaveBeenCalledWith('workspace', 'Subscription');
  });

  it('renders nothing when the flag is off', () => {
    mockApi.enabled = false;
    const { container } = renderList([account('Subscription', 'antigravity_login')]);
    expect(container.textContent).toBe('');
  });
});
