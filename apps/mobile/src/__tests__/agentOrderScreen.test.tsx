import type { FleetAgent, Workspace } from '@talyn/shared';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';

import { AgentsScreen } from '../features/agents/AgentsScreen';
import { fixture } from './workflowFixtures';

const mockLifecycle = fixture().lifecycle;
const mockLoad = jest.fn(async () => undefined);
const mockUpdate = jest.fn();
const mockRefresh = jest.fn(async () => undefined);
let mockWorkspace: Workspace;
let mockAntigravity = true;
let mockOffline = false;

jest.mock('@talyn/client/native', () => ({
  workspaces: { update: (...args: unknown[]) => mockUpdate(...args) },
}));
jest.mock('../auth/AuthProvider', () => ({
  useMobileRuntime: () => ({ workflow: { load: mockLoad }, lifecycle: mockLifecycle }),
  useWorkspace: () => ({ selected: 'ws' }),
  useNetwork: () => mockOffline ? 'offline' : 'online',
}));
jest.mock('../lib/features', () => ({ useFeatures: () => ({ antigravity: mockAntigravity }) }));
jest.mock('../workflow/hooks', () => ({
  useResource: (entity: string) => ({ status: 'ready', refresh: mockRefresh,
    data: entity === 'workspace' ? mockWorkspace : [
      { type: 'selfhosted', displayName: 'Talyn Fleet', connected: true, connectedAgents: ['claude', 'codex'], reauthAgents: [] },
    ],
  }),
}));
jest.mock('../features/more/useRemote', () => ({
  useRemote: () => ({ data: null, status: 'ready', refresh: mockRefresh }),
}));
jest.mock('../features/agents/connect/ConnectAgentSheet', () => ({
  ConnectAgentSheet: () => null, loadFleetAccounts: jest.fn(),
}));

beforeEach(() => {
  mockAntigravity = true;
  mockOffline = false;
  mockWorkspace = { id: 'ws', settings: {} } as Workspace;
  mockUpdate.mockReset().mockImplementation(async (_id: string, patch: { settings: { fleetAgentOrder: FleetAgent[] } }) => {
    mockWorkspace = { ...mockWorkspace, settings: { ...mockWorkspace.settings, ...patch.settings } };
    return mockWorkspace;
  });
});

it('saves an agent move and shows the new order', async () => {
  await render(<AgentsScreen />);
  await act(async () => { fireEvent.press(screen.getByLabelText('Codex, fallback position 2')); });
  await act(async () => { fireEvent.press(screen.getByText('Move up')); });
  await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('ws', {
    settings: { fleetAgentOrder: ['codex', 'claude', 'antigravity'] },
  }));
  expect(screen.getByLabelText('Codex, fallback position 1')).toBeTruthy();
  expect(mockLoad).toHaveBeenCalledWith('workspace');
});

it('preserves a hidden agent when the visible agents move', async () => {
  mockAntigravity = false;
  mockWorkspace.settings = { fleetAgentOrder: ['antigravity', 'claude', 'codex'] };
  await render(<AgentsScreen />);
  expect(screen.queryByLabelText(/Antigravity, fallback position/)).toBeNull();
  await act(async () => { fireEvent.press(screen.getByLabelText('Codex, fallback position 2')); });
  await act(async () => { fireEvent.press(screen.getByText('Move up')); });
  await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('ws', {
    settings: { fleetAgentOrder: ['antigravity', 'codex', 'claude'] },
  }));
});

it('shows a save failure and keeps the previous order', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  mockUpdate.mockRejectedValue(new Error('Could not save.'));
  await render(<AgentsScreen />);
  await act(async () => { fireEvent.press(screen.getByLabelText('Codex, fallback position 2')); });
  await act(async () => { fireEvent.press(screen.getByText('Move up')); });
  await waitFor(() => expect(alert).toHaveBeenCalledWith('Could not save the agent order', 'Could not save.'));
  expect(screen.getByLabelText('Codex, fallback position 2')).toBeTruthy();
  alert.mockRestore();
});

it('disables agent moves while offline', async () => {
  mockOffline = true;
  await render(<AgentsScreen />);
  expect(screen.getByLabelText('Codex, fallback position 2').props.accessibilityState.disabled).toBe(true);
});
