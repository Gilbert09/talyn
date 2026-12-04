import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FLEET_MODELS, defaultFleetModelForAgent, fleetAgentForModel, fleetAgentLabel, type Features, type FleetAgent, type Workspace } from '@talyn/shared';
import { AgentModelDefaults } from '../components/settings/AgentModelDefaults';
import { useWorkspaceStore } from '../stores/workspace';
import { useSpacesStore } from '../stores/spaces';
import { SESSION_DEFAULTS_KEY } from '../lib/sessionDefaults';

const { mockUpdate } = vi.hoisted(() => ({ mockUpdate: vi.fn() }));
vi.mock('../lib/api', () => ({ api: { workspaces: { update: mockUpdate } } }));

const agents: FleetAgent[] = ['claude', 'codex', 'antigravity'];
const modelSelect = (agent: FleetAgent) => screen.getByLabelText(`${fleetAgentLabel(agent)} default model`) as HTMLSelectElement;
const lastModel = (agent: FleetAgent) => FLEET_MODELS.filter((model) => fleetAgentForModel(model.id) === agent).at(-1)!.id;

beforeEach(() => {
  mockUpdate.mockReset().mockResolvedValue({});
  useWorkspaceStore.setState({
    currentWorkspaceId: 'ws', currentContext: { kind: 'personal', workspaceId: 'ws' },
    features: { antigravity: true, spaces: true } as Features,
    workspaces: [{ id: 'ws', name: 'Workspace', settings: {} } as Workspace],
  });
  useSpacesStore.setState({ teams: [] });
});
afterEach(() => { cleanup(); localStorage.removeItem(SESSION_DEFAULTS_KEY); });

it.each(agents)('shows %s models beside the other providers', (agent) => {
  localStorage.setItem(SESSION_DEFAULTS_KEY, JSON.stringify({ agent: 'claude' }));
  render(<AgentModelDefaults />);
  expect(screen.getAllByRole('combobox')).toHaveLength(3);
  expect([...modelSelect(agent).options].map((option) => option.value)).toEqual(
    FLEET_MODELS.filter((model) => fleetAgentForModel(model.id) === agent).map((model) => model.id),
  );
  expect(modelSelect(agent).value).toBe(defaultFleetModelForAgent(agent));
});

it.each(agents)('saves the %s choice and keeps the other defaults', async (agent) => {
  const fleetModels = Object.fromEntries(agents.map((item) => [item, defaultFleetModelForAgent(item)]));
  useWorkspaceStore.setState({ workspaces: [{ id: 'ws', settings: { fleetModels, fleetSwitchAtPercent: 95 } } as Workspace] });
  localStorage.setItem(SESSION_DEFAULTS_KEY, JSON.stringify({ agent: 'claude' }));
  render(<AgentModelDefaults />);
  fireEvent.change(modelSelect(agent), { target: { value: lastModel(agent) } });
  const expected = { ...fleetModels, [agent]: lastModel(agent) };
  await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('ws', { settings: { fleetModels: expected } }));
  await waitFor(() => expect(modelSelect(agent).value).toBe(lastModel(agent)));
  expect(useWorkspaceStore.getState().workspaces[0].settings).toMatchObject({ fleetModels: expected, fleetSwitchAtPercent: 95 });
  expect(JSON.parse(localStorage.getItem(SESSION_DEFAULTS_KEY)!)).toEqual({ agent: 'claude' });
});

it('reads the legacy choice only for its provider', () => {
  useWorkspaceStore.setState({ workspaces: [{ id: 'ws', settings: { fleetModel: lastModel('codex') } } as Workspace] });
  render(<AgentModelDefaults />);
  expect(modelSelect('codex').value).toBe(lastModel('codex'));
  expect(modelSelect('claude').value).toBe(defaultFleetModelForAgent('claude'));
});

it('keeps hidden provider defaults when another provider changes', async () => {
  const antigravity = lastModel('antigravity');
  useWorkspaceStore.setState({ features: { antigravity: false } as Features,
    workspaces: [{ id: 'ws', settings: { fleetModels: { antigravity } } } as Workspace] });
  render(<AgentModelDefaults />);
  expect(screen.queryByLabelText('Antigravity default model')).toBeNull();
  fireEvent.change(modelSelect('claude'), { target: { value: lastModel('claude') } });
  await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('ws', {
    settings: { fleetModels: { antigravity, claude: lastModel('claude') } },
  }));
});

it('keeps all selectors disabled until a save ends', async () => {
  let finish: (value: unknown) => void = () => undefined;
  mockUpdate.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  render(<AgentModelDefaults />);
  fireEvent.change(modelSelect('claude'), { target: { value: lastModel('claude') } });
  expect(screen.getAllByRole('combobox').every((select) => (select as HTMLSelectElement).disabled)).toBe(true);
  await act(async () => { finish({}); });
  await waitFor(() => expect(modelSelect('codex').disabled).toBe(false));
});

it('shows a save error and keeps the saved choice', async () => {
  mockUpdate.mockRejectedValue(new Error('Could not save.'));
  render(<AgentModelDefaults />);
  fireEvent.change(modelSelect('claude'), { target: { value: lastModel('claude') } });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Could not save.'));
  expect(modelSelect('claude').value).toBe(defaultFleetModelForAgent('claude'));
  expect(modelSelect('codex').disabled).toBe(false);
});

it('disables the selectors without a workspace', () => {
  useWorkspaceStore.setState({ currentWorkspaceId: null, workspaces: [] });
  render(<AgentModelDefaults />);
  expect(screen.getAllByRole('combobox').every((select) => (select as HTMLSelectElement).disabled)).toBe(true);
});

it('edits the home workspace in a space', async () => {
  useSpacesStore.setState({ teams: [{ id: 'team', name: 'Team', role: 'member', homeWorkspaceId: 'home', createdAt: '',
    spaces: [{ id: 'space', teamId: 'team', name: 'Project', color: null, image: null, createdByUserId: null, archivedAt: null, createdAt: '', updatedAt: '' }] }] });
  useWorkspaceStore.setState({ currentContext: { kind: 'space', spaceId: 'space' },
    workspaces: [useWorkspaceStore.getState().workspaces[0], { id: 'home', name: 'Home', settings: {} } as Workspace] });
  render(<AgentModelDefaults />);
  expect(screen.getByText('Sessions you start in Project use the settings of Home.')).toBeTruthy();
  fireEvent.change(modelSelect('codex'), { target: { value: lastModel('codex') } });
  await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('home', { settings: { fleetModels: { codex: lastModel('codex') } } }));
  expect(useWorkspaceStore.getState().workspaces[0].settings?.fleetModels).toBeUndefined();
});

it('updates the active task default when its provider model changes', async () => {
  useWorkspaceStore.setState({ workspaces: [{ id: 'ws', settings: { fleetModel: defaultFleetModelForAgent('claude') } } as Workspace] });
  render(<AgentModelDefaults />);
  fireEvent.change(modelSelect('claude'), { target: { value: lastModel('claude') } });
  await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('ws', {
    settings: { fleetModels: { claude: lastModel('claude') }, fleetModel: lastModel('claude') },
  }));
});
