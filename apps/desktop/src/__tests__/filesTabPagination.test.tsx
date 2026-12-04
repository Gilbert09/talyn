import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Workbench } from '@talyn/shared';
import { FilesTab } from '../renderer/components/workbench/FilesTab';
import type { WorkbenchOps } from '../renderer/lib/workbenchOps';

jest.mock('../renderer/components/workbench/CodeViewer', () => ({ __esModule: true, default: () => <pre data-testid="code-viewer" /> }));

jest.mock('../renderer/lib/fileIconUrl', () => ({ loadFileIconUrl: async () => null }));

const workbench = { id: 'large-files' } as Workbench;
const paths = (count: number, prefix = '') => Array.from({ length: count }, (_, i) => `${prefix}file-${String(i).padStart(5, '0')}.ts`);
const makeOps = (files: WorkbenchOps['files']) => ({ unavailable: null, files, readFile: jest.fn(async () => ({ content: 'text', binary: false })) }) as unknown as WorkbenchOps;
const tree = () => within(screen.getByTestId('file-tree'));
const pages = () => within(screen.getByLabelText('Files pages'));
const rows = () => screen.getByTestId('file-tree').querySelectorAll('li');

afterEach(cleanup);

describe('large file trees', () => {
  it.each([0, 1, 100, 101, 10000])('mounts a bounded page for %i files', async (count) => {
    const ops = makeOps(jest.fn(async () => ({ paths: paths(count) })));
    render(<FilesTab workbench={workbench} ops={ops} visible />);
    await screen.findByText(`${count} files`);
    expect(rows()).toHaveLength(Math.min(100, count));
    expect(tree().queryAllByRole('navigation')).toHaveLength(count > 100 ? 1 : 0);
    expect(ops.readFile).not.toHaveBeenCalled();
  });

  it('replaces rows on each page and opens a file from a later page', async () => {
    const ops = makeOps(jest.fn(async () => ({ paths: paths(201) })));
    render(<FilesTab workbench={workbench} ops={ops} visible />);
    await screen.findByText('201 files');
    expect(pages().getByRole('button', { name: 'Previous page' })).toBeDisabled();
    fireEvent.click(pages().getByRole('button', { name: 'Next page' }));
    expect(tree().queryByText('file-00000.ts')).toBeNull();
    expect(rows()).toHaveLength(100);
    fireEvent.click(pages().getByRole('button', { name: 'Next page' }));
    expect(rows()).toHaveLength(1);
    expect(tree().getByText('201–201 of 201')).toBeInTheDocument();
    expect(pages().getByRole('button', { name: 'Next page' })).toBeDisabled();
    fireEvent.click(tree().getByText('file-00200.ts'));
    await screen.findByTestId('code-viewer');
    expect(ops.readFile).toHaveBeenCalledWith('file-00200.ts');
    fireEvent.click(pages().getByRole('button', { name: 'Previous page' }));
    expect(tree().getByText('file-00100.ts')).toBeInTheDocument();
    expect(tree().queryByText('file-00200.ts')).toBeNull();
  });

  it('bounds expanded folders across the whole tree', async () => {
    render(<FilesTab workbench={workbench} ops={makeOps(jest.fn(async () => ({ paths: [...paths(80, 'a/'), ...paths(80, 'b/')] })))} visible />);
    await screen.findByText('160 files');
    fireEvent.click(tree().getByText('a'));
    fireEvent.click(tree().getByText('b'));
    expect(rows()).toHaveLength(100);
    fireEvent.click(pages().getByRole('button', { name: 'Next page' }));
    expect(rows()).toHaveLength(62);
    expect(tree().getByTitle('Open b/file-00079.ts')).toBeInTheDocument();
  });

  it('clamps a page when files disappear and resets when the session changes', async () => {
    const files = jest.fn().mockResolvedValueOnce({ paths: paths(250) }).mockResolvedValue({ paths: paths(120) });
    const ops = makeOps(files);
    const view = render(<FilesTab workbench={workbench} ops={ops} visible />);
    await screen.findByText('250 files');
    fireEvent.click(pages().getByRole('button', { name: 'Next page' }));
    fireEvent.click(pages().getByRole('button', { name: 'Next page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh the file list' }));
    await screen.findByText('120 files');
    expect(rows()).toHaveLength(20);
    expect(tree().getByText('101–120 of 120')).toBeInTheDocument();
    view.rerender(<FilesTab workbench={{ ...workbench, id: 'other' }} ops={ops} visible />);
    expect(await screen.findByText('file-00000.ts')).toBeInTheDocument();
    expect(tree().getByText('1–100 of 120')).toBeInTheDocument();
  });
});
