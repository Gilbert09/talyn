import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AntigravitySignIn } from '../features/agents/connect/AntigravitySignIn';
const mockStart = jest.fn(async () => ({ loginId: 'login', url: 'https://accounts.google.com/test' }));
const mockComplete = jest.fn(async () => ({ accountId: 'account' }));
const mockCancel = jest.fn(async () => undefined);
const mockOpen = jest.fn(async () => undefined);
jest.mock('@talyn/client/native', () => ({ cloudProviders: {
  startAntigravitySignIn: (...args: unknown[]) => mockStart(...args as []),
  completeAntigravitySignIn: (...args: unknown[]) => mockComplete(...args as []),
  cancelAntigravitySignIn: (...args: unknown[]) => mockCancel(...args as []),
} }));
jest.mock('expo-web-browser', () => ({ openBrowserAsync: (...args: unknown[]) => mockOpen(...args as []) }));

it('opens Google and completes the pasted code in the app', async () => {
  const connected = jest.fn();
  render(<AntigravitySignIn workspaceId="workspace" onConnected={connected} />);
  fireEvent.press(screen.getByText('Sign in to Google Antigravity'));
  fireEvent.changeText(await screen.findByLabelText('Code from Google'), 'manual-code');
  fireEvent.press(screen.getByText('Finish sign-in'));
  await waitFor(() => expect(connected).toHaveBeenCalledWith('account'));
  expect(mockOpen).toHaveBeenCalledWith('https://accounts.google.com/test');
  expect(mockComplete).toHaveBeenCalledWith('workspace', 'login', 'manual-code');
});
