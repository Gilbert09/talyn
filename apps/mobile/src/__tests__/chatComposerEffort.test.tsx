import type { WorkbenchEffort } from '@talyn/shared';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';

import { WorkbenchDetailScreen } from '../features/sessions/WorkbenchDetailScreen';
import { chat, deferred, fixture, session } from './workflowFixtures';

jest.setTimeout(15000);

let mockActive = fixture();
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: 'session-one' }),
  Link: ({ children }: { children: React.ReactNode }) => children,
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: () => true }),
  Stack: { Screen: () => null },
}));
jest.mock('../auth/AuthProvider', () => ({
  useMobileRuntime: () => ({ workflow: mockActive.store, auth: { getAccessToken: async () => 'token' } }), useNetwork: () => 'online',
  useWorkspace: () => ({ selected: 'one', choices: [{ id: 'one', name: 'Test workspace' }] }),
}));
jest.mock('@talyn/client/native', () => ({ ...jest.requireActual('@talyn/client/native'), getApiBaseUrl: () => 'https://api.test' }));

beforeEach(() => {
  mockActive.store.dispose(); mockActive = fixture(); jest.clearAllMocks();
  mockActive.api.workbenches.events.mockResolvedValue({ events: [], cursor: 0, oldestSeq: 1, hasOlder: false });
});
afterEach(() => { mockActive.store.dispose(); jest.restoreAllMocks(); });

const chip = (label: string) => screen.findByRole('button', { name: `Reasoning effort: ${label}. Change effort` });

describe('composer effort', () => {
  it.each<[WorkbenchEffort | null, string]>([
    [null, 'High'],
    ['low', 'Low'],
    ['medium', 'Medium'],
    ['high', 'High'],
    ['xhigh', 'Extra high'],
    ['max', 'Max'],
  ])('shows the chat effort %j as %s', async (effort, label) => {
    mockActive.api.workbenches.get.mockResolvedValue(session({ chats: [chat({ effort })] }));
    await render(<WorkbenchDetailScreen kind="session" />);
    expect(await chip(label)).toBeVisible();
  });

  it.each<[string, WorkbenchEffort]>([
    ['Low', 'low'],
    ['Medium', 'medium'],
    ['Extra high', 'xhigh'],
    ['Max', 'max'],
  ])('changes the chat effort to %s', async (label, effort) => {
    await render(<WorkbenchDetailScreen kind="session" />);
    await fireEvent.press(await chip('High'));
    await fireEvent.press(await screen.findByRole('button', { name: label }));
    expect(mockActive.api.workbenches.updateChat).toHaveBeenCalledWith('chat-one', { effort });
    expect(await chip(label)).toBeVisible();
  });

  it('shows the new effort before the server answers', async () => {
    const pending = deferred<ReturnType<typeof chat>>();
    mockActive.api.workbenches.updateChat.mockReturnValue(pending.promise);
    await render(<WorkbenchDetailScreen kind="session" />);
    await fireEvent.press(await chip('High'));
    await fireEvent.press(await screen.findByRole('button', { name: 'Max' }));
    expect(await chip('Max')).toBeVisible();
    pending.resolve(chat({ effort: 'max' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reasoning effort: Max. Change effort' })).toBeVisible());
  });

  it('does not call the server for the effort the chat has', async () => {
    await render(<WorkbenchDetailScreen kind="session" />);
    await fireEvent.press(await chip('High'));
    await fireEvent.press(await screen.findByRole('button', { name: 'High' }));
    expect(mockActive.api.workbenches.updateChat).not.toHaveBeenCalled();
  });

  it('puts the earlier effort back and tells the person when the change fails', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    mockActive.api.workbenches.updateChat.mockRejectedValue({ status: 500 });
    await render(<WorkbenchDetailScreen kind="session" />);
    await fireEvent.press(await chip('High'));
    await fireEvent.press(await screen.findByRole('button', { name: 'Low' }));
    await waitFor(() => expect(alert).toHaveBeenCalledWith('Could not change the reasoning effort', 'Try again.'));
    expect(await chip('High')).toBeVisible();
  });
});
