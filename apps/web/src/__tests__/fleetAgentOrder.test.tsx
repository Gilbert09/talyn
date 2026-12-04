import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Features, Workspace } from '@talyn/shared';
import { FleetAgentOrder } from '../components/settings/FleetAgentOrder';
import { useWorkspaceStore } from '../stores/workspace';

const { update } = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock('../lib/api', () => ({ api: { workspaces: { update } } }));

beforeEach(() => {
  update.mockReset().mockResolvedValue({});
  useWorkspaceStore.setState({
    currentWorkspaceId: 'ws',
    features: { antigravity: true } as Features,
    workspaces: [{ id: 'ws', settings: { fleetSwitchAtPercent: 95 } } as Workspace],
  });
});
afterEach(cleanup);

it('shows the default order and disables moves past either end', () => {
  render(<FleetAgentOrder />);
  expect(within(screen.getByRole('list', { name: 'Agent fallback order' })).getAllByRole('listitem')
    .map((row) => row.textContent)).toEqual(['1. Claude', '2. Codex', '3. Antigravity']);
  expect((screen.getByRole('button', { name: 'Move Claude up' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: 'Move Antigravity down' }) as HTMLButtonElement).disabled).toBe(true);
});

it('saves the order and keeps other settings', async () => {
  render(<FleetAgentOrder />);
  fireEvent.click(screen.getByRole('button', { name: 'Move Codex up' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith('ws', { settings: { fleetAgentOrder: ['codex', 'claude', 'antigravity'] } }));
  await waitFor(() => expect(screen.getByText('1. Codex')).toBeTruthy());
  expect(useWorkspaceStore.getState().workspaces[0].settings).toMatchObject({
    fleetSwitchAtPercent: 95, fleetAgentOrder: ['codex', 'claude', 'antigravity'],
  });
});

it('keeps hidden agents in the saved order', async () => {
  useWorkspaceStore.setState({
    features: { antigravity: false } as Features,
    workspaces: [{ id: 'ws', settings: { fleetAgentOrder: ['antigravity', 'claude', 'codex'] } } as Workspace],
  });
  render(<FleetAgentOrder />);
  expect(screen.queryByRole('button', { name: /Move Antigravity/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Move Codex up' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith('ws', { settings: { fleetAgentOrder: ['antigravity', 'codex', 'claude'] } }));
});

it('shows a save error and keeps the previous order', async () => {
  update.mockRejectedValue(new Error('Could not save.'));
  render(<FleetAgentOrder />);
  fireEvent.click(screen.getByRole('button', { name: 'Move Codex up' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Could not save.'));
  expect(screen.getByText('1. Claude')).toBeTruthy();
  expect(useWorkspaceStore.getState().workspaces[0].settings?.fleetAgentOrder).toBeUndefined();
});

it('blocks more changes until the save ends', async () => {
  let finish: (value: unknown) => void = () => undefined;
  update.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  render(<FleetAgentOrder />);
  fireEvent.click(screen.getByRole('button', { name: 'Move Codex up' }));
  expect(screen.getAllByRole('button').every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Move Codex up' }));
  expect(update).toHaveBeenCalledTimes(1);
  finish({});
  await waitFor(() => expect(screen.getByText('1. Codex')).toBeTruthy());
});
