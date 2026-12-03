import '@testing-library/jest-dom';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Features, Workbench } from '@talyn/shared';
import { SessionPreviewChips } from '../renderer/components/workbench/SessionPreviewChips';
import { useWorkspaceStore } from '../renderer/stores/workspace';
import { useWorkbenchStore } from '../renderer/stores/workbenches';
import { usePreviewStatusStore } from '../renderer/stores/previewStatus';
import type { WorkbenchOps } from '../renderer/lib/workbenchOps';

const previewGet = jest.fn();
const previewLink = jest.fn();
const openExternal = jest.fn();
jest.mock('../renderer/lib/api', () => ({
  api: {
    repositories: { preview: { get: (...args: unknown[]) => previewGet(...args) } },
    workbenches: { previewLink: (...args: unknown[]) => previewLink(...args) },
  },
  ApiError: class extends Error {},
  API_BASE_URL: 'https://api.example.com',
  getAccessToken: async () => 'token',
}));
jest.mock('../renderer/lib/previewProbe', () => ({ previewPortAnswers: async () => false }));
jest.mock('../renderer/lib/openExternal', () => ({ openExternal: (...args: unknown[]) => openExternal(...args) }));
jest.mock('../renderer/stores/toast', () => ({ toast: { error: jest.fn(), success: jest.fn() } }));

const wb = { id: 'wb1', repositoryId: 'repo', runtime: 'sandbox', status: 'ready' } as Workbench;
const ops = { runScript: jest.fn(), unavailable: null } as unknown as WorkbenchOps;

const twoPorts = {
  target: 'sandbox',
  ports: [{ port: 5001, primary: true }, { port: 3130, label: 'docs' }],
  reasons: ['Found port 5001 in .talyn/settings.toml.', 'Found port 3130 in the package.json dev script.'],
  source: 'detected',
};

beforeEach(() => {
  jest.clearAllMocks();
  previewGet.mockResolvedValue(twoPorts);
  previewLink.mockImplementation(async (_id: string, port: number) => ({ url: `https://abc-${port}.preview.test/` }));
  useWorkspaceStore.setState({ features: { workbenches: true, previewLinks: true } as Features });
  useWorkbenchStore.setState({ scriptOutput: { wb1: { run: { running: true } } } } as never);
  usePreviewStatusStore.setState({ ports: {}, picked: {}, runStarting: {} });
});
afterEach(cleanup);

const openMenu = async () => {
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Choose a preview port (2 ports)' }), { key: 'Enter' });
};

it('shows one button for the main port and a menu for the others', async () => {
  render(<SessionPreviewChips workbench={wb} ops={ops} />);
  expect(await screen.findByRole('button', { name: 'Open preview :5001' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /3130/ })).not.toBeInTheDocument();
  await openMenu();
  const items = screen.getAllByRole('menuitem');
  expect(items).toHaveLength(2);
  expect(items[0]).toHaveTextContent('Port 5001');
  expect(items[0]).toHaveTextContent('main');
  expect(items[0]).toHaveTextContent('Found port 5001 in .talyn/settings.toml.');
  expect(items[1]).toHaveTextContent('docs');
  expect(items[1]).toHaveTextContent('Found port 3130 in the package.json dev script.');
});

it('opens a port from the menu and then shows it on the button', async () => {
  usePreviewStatusStore.getState().set('wb1', 3130, 'live');
  usePreviewStatusStore.getState().set('wb1', 5001, 'live');
  render(<SessionPreviewChips workbench={wb} ops={ops} />);
  expect(await screen.findByRole('button', { name: 'preview :5001' })).toBeInTheDocument();
  await openMenu();
  fireEvent.click(screen.getAllByRole('menuitem')[1]);
  await waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://abc-3130.preview.test/'));
  expect(await screen.findByRole('button', { name: 'preview :3130 (docs)' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Copy a share link for port 3130' })).toBeInTheDocument();
});

it.each([
  ['a starting port', () => usePreviewStatusStore.getState().set('wb1', 3130, 'starting'), 'Starting preview :3130 (docs)…'],
  ['a live port over an idle main port', () => usePreviewStatusStore.getState().set('wb1', 3130, 'live'), 'preview :3130 (docs)'],
  ['the port picked last', () => usePreviewStatusStore.getState().pick('wb1', 3130), 'Open preview :3130 (docs)'],
])('puts %s on the button', async (_name, setup, name) => {
  setup();
  render(<SessionPreviewChips workbench={wb} ops={ops} />);
  expect(await screen.findByRole('button', { name })).toBeInTheDocument();
});

it('shows no menu for one port', async () => {
  previewGet.mockResolvedValue({ target: 'sandbox', ports: [{ port: 5173 }], reasons: [], source: 'file' });
  render(<SessionPreviewChips workbench={wb} ops={ops} />);
  expect(await screen.findByRole('button', { name: 'Open preview :5173' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Choose a preview port/ })).not.toBeInTheDocument();
});

it('uses the Talyn default port when the repository names none', async () => {
  previewGet.mockResolvedValue({ target: 'sandbox', ports: [], reasons: [], source: 'none' });
  render(<SessionPreviewChips workbench={wb} ops={ops} />);
  const button = await screen.findByRole('button', { name: 'Open preview :3000' });
  expect(button.getAttribute('title')).toContain('Talyn default port');
});
