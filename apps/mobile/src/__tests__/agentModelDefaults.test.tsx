import { FLEET_MODELS, defaultFleetModelForAgent, fleetAgentForModel, type FleetAgent, type Workspace } from '@talyn/shared';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';

import type { SheetRequest } from '../components/UI';
import { AgentModelDefaults } from '../features/agents/AgentModelDefaults';
import { agentLabel, modelLabel } from '../lib/models';

const mockUpdate = jest.fn();
const refresh = jest.fn(async () => undefined);
const openSheet = jest.fn<void, [SheetRequest]>();
let mockAntigravity = true;
let workspace: Workspace;

jest.mock('@talyn/client/native', () => ({ workspaces: { update: (...args: unknown[]) => mockUpdate(...args) } }));
jest.mock('../lib/features', () => ({ useFeatures: () => ({ antigravity: mockAntigravity }) }));

const lastModel = (agent: FleetAgent) => FLEET_MODELS.filter((model) => fleetAgentForModel(model.id) === agent).at(-1)!;
const row = (agent: FleetAgent, model = defaultFleetModelForAgent(agent)) =>
  screen.getByLabelText(`${agentLabel(agent)} default model. ${modelLabel(model, agent)}.`);

beforeEach(() => {
  mockAntigravity = true;
  workspace = { id: 'ws', settings: { fleetModels: { antigravity: lastModel('antigravity').id } } } as Workspace;
  mockUpdate.mockReset().mockResolvedValue({});
  openSheet.mockClear();
});

it.each(['claude', 'codex', 'antigravity'] as const)('shows %s choices and preserves the other defaults', async (agent) => {
  await render(<AgentModelDefaults workspace={workspace} refresh={refresh} offline={false} openSheet={openSheet} />);
  await fireEvent.press(row(agent, agent === 'antigravity' ? lastModel(agent).id : undefined));
  const sheet = openSheet.mock.calls[0][0];
  const models = FLEET_MODELS.filter((model) => fleetAgentForModel(model.id) === agent);
  expect(sheet.actions?.map((action) => action.label)).toEqual(models.map((model) => model.label));
  const choice = sheet.actions?.find((action) => action.label === lastModel(agent).label);
  await act(async () => { choice?.onPress?.(); });
  await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('ws', {
    settings: { fleetModels: { ...workspace.settings?.fleetModels, [agent]: lastModel(agent).id } },
  }));
  expect(refresh).toHaveBeenCalled();
});

it('hides Antigravity when it is disabled', async () => {
  mockAntigravity = false;
  await render(<AgentModelDefaults workspace={workspace} refresh={refresh} offline={false} openSheet={openSheet} />);
  expect(screen.queryByText('Antigravity model')).toBeNull();
});

it('disables the model rows while offline', async () => {
  await render(<AgentModelDefaults workspace={workspace} refresh={refresh} offline openSheet={openSheet} />);
  expect(row('claude').props.accessibilityState.disabled).toBe(true);
  expect(row('codex').props.accessibilityState.disabled).toBe(true);
});

it('shows a save failure and restores the saved model', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  mockUpdate.mockRejectedValue(new Error('Could not save.'));
  await render(<AgentModelDefaults workspace={workspace} refresh={refresh} offline={false} openSheet={openSheet} />);
  await fireEvent.press(row('claude'));
  await act(async () => { openSheet.mock.calls[0][0].actions?.find((action) => action.label === lastModel('claude').label)?.onPress?.(); });
  await waitFor(() => expect(alert).toHaveBeenCalledWith('Could not save the model', 'Could not save.'));
  expect(row('claude')).toBeTruthy();
  alert.mockRestore();
});

it('updates the active task default when its provider model changes', async () => {
  workspace.settings = { fleetModel: defaultFleetModelForAgent('claude') };
  await render(<AgentModelDefaults workspace={workspace} refresh={refresh} offline={false} openSheet={openSheet} />);
  await fireEvent.press(row('claude'));
  await act(async () => { openSheet.mock.calls[0][0].actions?.find((action) => action.label === lastModel('claude').label)?.onPress?.(); });
  await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('ws', {
    settings: { fleetModels: { claude: lastModel('claude').id }, fleetModel: lastModel('claude').id },
  }));
});
