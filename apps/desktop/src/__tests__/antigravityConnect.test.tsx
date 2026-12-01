import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AntigravityConnect } from '../renderer/components/settings/AntigravityConnect';

const mockApi = ({ start: jest.fn(), complete: jest.fn(), cancel: jest.fn(), add: jest.fn(), open: jest.fn(), enabled: true });
jest.mock('../renderer/stores/workspace', () => ({ useWorkspaceStore: (select: (state: unknown) => unknown) => select({ features: { antigravity: mockApi.enabled } }) }));
jest.mock('../renderer/lib/api', () => ({ api: { cloudProviders: { startAntigravitySignIn: (...args: unknown[]) => mockApi.start(...args),
  completeAntigravitySignIn: (...args: unknown[]) => mockApi.complete(...args), cancelAntigravitySignIn: (...args: unknown[]) => mockApi.cancel(...args), fleetAccounts: { add: (...args: unknown[]) => mockApi.add(...args) } } } }));
jest.mock('../renderer/lib/openExternal', () => ({ prepareSignInWindow: () => ({ open: mockApi.open, close: () => undefined }) }));

beforeEach(() => {
  jest.clearAllMocks(); mockApi.enabled = true;
  mockApi.start.mockResolvedValue({ loginId: 'login', url: 'https://accounts.google.com/test' });
  mockApi.complete.mockResolvedValue({ accountId: 'account' });
  mockApi.cancel.mockResolvedValue(undefined); mockApi.add.mockResolvedValue({ id: 'account' });
});
afterEach(cleanup);

describe('Antigravity connect', () => {
  it('hides both cards when the flag is off', () => {
    mockApi.enabled = false;
    const { container } = render(<AntigravityConnect workspaceId="workspace" onChanged={async () => undefined} />);
    expect(container.textContent).toBe('');
  });
  it('opens the URL and submits the pasted code', async () => {
    const changed = jest.fn(async () => undefined);
    render(<AntigravityConnect workspaceId="workspace" onChanged={changed} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Google Antigravity' }));
    fireEvent.change(await screen.findByLabelText('Code from Google'), { target: { value: 'code' } });
    expect(mockApi.open).toHaveBeenCalledWith('https://accounts.google.com/test');
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(mockApi.complete).toHaveBeenCalledWith('workspace', 'login', 'code');
  });
  it('saves a Gemini API key', async () => {
    render(<AntigravityConnect workspaceId="workspace" onChanged={async () => undefined} />);
    fireEvent.change(screen.getByLabelText('Gemini API key'), { target: { value: 'gemini-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect Gemini API key' }));
    await waitFor(() => expect(mockApi.add).toHaveBeenCalledWith('workspace', 'antigravity', 'gemini_key', 'gemini-key'));
  });
  it('cancels the box when the form closes', async () => {
    const view = render(<AntigravityConnect workspaceId="workspace" onChanged={async () => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Google Antigravity' }));
    await screen.findByLabelText('Code from Google');
    view.unmount();
    expect(mockApi.cancel).toHaveBeenCalledWith('workspace', 'login');
  });
});
