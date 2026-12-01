import { formatDiffCommentsMessage, type DiffComment, type Workbench } from '@talyn/shared';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Alert } from 'react-native';

import { parseUnifiedDiff } from '../features/sessions/changes';
import {
  commentsForFile, DIFF_COMMENTS_KEY, diffComments, DiffCommentStore, nextSelection, selectedLines, type LineSelection,
} from '../features/sessions/diffComments';
import { WorkbenchDetailScreen } from '../features/sessions/WorkbenchDetailScreen';
import { fixture, session } from './workflowFixtures';

jest.setTimeout(20000);

let mockActive = fixture();
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: () => true };
const mockSaved = new Map<string, string>();
jest.mock('@react-native-async-storage/async-storage', () => ({ __esModule: true, default: {
  getItem: jest.fn(async (key: string) => mockSaved.get(key) ?? null),
  setItem: jest.fn(async (key: string, value: string) => { mockSaved.set(key, value); }),
} }));
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: 'session-one' }),
  usePathname: () => '/sessions/session-one',
  Link: ({ children }: { children: React.ReactNode }) => children,
  useRouter: () => mockRouter,
  Stack: { Screen: ({ options }: { options?: { headerRight?: () => React.ReactNode } }) => options?.headerRight?.() ?? null },
  router: { navigate: jest.fn() },
}));
jest.mock('../auth/AuthProvider', () => ({
  useMobileRuntime: () => ({ workflow: mockActive.store, lifecycle: mockActive.lifecycle }), useNetwork: () => 'online',
  useWorkspace: () => ({ status: 'ready', selected: 'one', choices: [{ id: 'one', name: 'Test workspace' }] }),
  useAuth: () => ({ user: { id: 'user-one' } }),
}));

const patch = ['diff --git a/src/app.ts b/src/app.ts', '--- a/src/app.ts', '+++ b/src/app.ts', '@@ -1,2 +1,3 @@', ' keep', '-gone line', '+added line', '+second'].join('\n');
const appFile = { path: 'src/app.ts', status: 'modified', added: 2, removed: 1, binary: false };
const combined = { files: [appFile, { path: 'README.md', status: 'added', added: 4, removed: 0, binary: false }], base: 'abc', headSha: 'def' };
const split = { ...combined, uncommitted: [appFile], committed: [appFile] };

const draft = (patch_: Partial<DiffComment> = {}): DiffComment => ({
  id: 'c1', path: 'src/app.ts', side: 'additions', startLine: 2, endLine: 2, text: 'Rename this', scope: 'combined', code: ['added line'], ...patch_,
});
const api = () => mockActive.api.workbenches as unknown as Record<string, jest.Mock>;

beforeEach(() => {
  mockActive.store.dispose(); mockActive = fixture();
  Object.assign(mockActive.api.workbenches, {
    changes: jest.fn(async () => combined),
    diff: jest.fn(async () => ({ patch })),
    background: jest.fn(async () => ({ workbenchId: 'session-one', jobs: [], wakeups: [] })),
    createChat: jest.fn(async () => ({ id: 'chat-new' })),
  });
  mockSaved.clear();
  diffComments.reset();
});
afterEach(() => { mockActive.store.dispose(); jest.restoreAllMocks(); });

async function openChanges() {
  await render(<WorkbenchDetailScreen kind="session" />);
  await fireEvent.press(await screen.findByRole('button', { name: 'Session actions' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Changes' }));
}
async function openFile(name: RegExp = /^Modified: src\/app\.ts/) {
  await fireEvent.press((await screen.findAllByRole('button', { name }))[0]);
  await screen.findByLabelText('Added line 2: added line');
}
const tapLine = (label: string) => fireEvent.press(screen.getByRole('button', { name: label }));
async function writeAndAdd(text: string, button = 'Add comment') {
  await fireEvent.changeText(screen.getByLabelText('Line comment'), text);
  await fireEvent.press(screen.getByRole('button', { name: button }));
}

const flush = () => new Promise((resolve) => { setTimeout(resolve, 0); });

describe('draft store', () => {
  const storage = () => {
    const values = new Map<string, string>();
    return { values, storage: { getItem: jest.fn(async (key: string) => values.get(key) ?? null), setItem: jest.fn(async (key: string, value: string) => { values.set(key, value); }) } };
  };
  it('saves drafts to the device and reads them back in a new run', async () => {
    const { values, storage: device } = storage();
    const first = new DiffCommentStore(() => device);
    first.add('session-one', draft());
    first.update('session-one', 'c1', 'Changed');
    await flush();
    expect(JSON.parse(values.get(DIFF_COMMENTS_KEY)!)).toEqual({ 'session-one': [draft({ text: 'Changed' })] });
    const second = new DiffCommentStore(() => device);
    await second.load();
    expect(second.list('session-one')).toEqual([draft({ text: 'Changed' })]);
  });
  it('keeps a change made before the saved copy is read', async () => {
    const { values, storage: device } = storage();
    values.set(DIFF_COMMENTS_KEY, JSON.stringify({ 'session-one': [draft()], 'session-two': [draft({ id: 'c2' })] }));
    const store = new DiffCommentStore(() => device);
    store.remove('session-one', 'c1');
    await store.load();
    expect(store.list('session-one')).toEqual([]);
    expect(store.list('session-two')).toEqual([draft({ id: 'c2' })]);
  });
  it('keeps only the newest 50 sessions on the device', async () => {
    const { values, storage: device } = storage();
    const store = new DiffCommentStore(() => device);
    for (let i = 0; i < 55; i++) store.add(`session-${i}`, draft());
    await flush();
    const saved = JSON.parse(values.get(DIFF_COMMENTS_KEY)!) as Record<string, unknown>;
    expect(Object.keys(saved)).toHaveLength(50);
    expect(saved['session-0']).toBeUndefined();
    expect(saved['session-54']).toBeDefined();
  });
  it.each([
    ['no storage', () => null],
    ['a failed write', () => ({ getItem: async () => null, setItem: async () => { throw new Error('full'); } })],
    ['corrupt data', () => ({ getItem: async () => '{', setItem: async () => {} })],
  ])('keeps working with %s', async (_name, device) => {
    const store = new DiffCommentStore(device);
    await store.load();
    store.add('session-one', draft());
    expect(store.list('session-one')).toEqual([draft()]);
  });
});

describe('commentsForFile', () => {
  const list = [draft({ id: 'a', scope: 'committed' }), draft({ id: 'b', scope: 'uncommitted' }), draft({ id: 'c', scope: undefined }), draft({ id: 'd', path: 'other.ts' })];
  it.each([
    ['committed', ['a', 'c']],
    ['uncommitted', ['b', 'c']],
    ['combined', ['c']],
  ] as const)('shows drafts of the %s diff and drafts with no scope', (scope, ids) => {
    expect(commentsForFile(list, 'src/app.ts', scope).map((c) => c.id)).toEqual(ids);
  });
});

describe('line selection', () => {
  const add = (line: number) => ({ side: 'additions' as const, line });
  const del = (line: number) => ({ side: 'deletions' as const, line });
  const pick = (taps: Array<{ side: 'additions' | 'deletions'; line: number }>) =>
    taps.reduce<LineSelection | null>((current, tap) => nextSelection(patch, current, tap), null);
  it.each([
    ['one line', [add(2)], { side: 'additions', startLine: 2, endLine: 2 }],
    ['a range down', [add(2), add(3)], { side: 'additions', startLine: 2, endLine: 3 }],
    ['a range up', [add(3), add(1)], { side: 'additions', startLine: 1, endLine: 3 }],
    ['a removed line', [del(2)], { side: 'deletions', startLine: 2, endLine: 2 }],
    ['removed into added', [del(2), add(3)], { side: 'deletions', startLine: 2, endSide: 'additions', endLine: 3 }],
    ['added back to removed', [add(3), del(2)], { side: 'deletions', startLine: 2, endSide: 'additions', endLine: 3 }],
    ['a shorter range from the first line', [add(1), add(3), add(2)], { side: 'additions', startLine: 1, endLine: 2 }],
  ] as const)('selects %s', (_name, taps, expected) => {
    const { anchor: _anchor, ...range } = pick([...taps])!;
    expect(range).toEqual(expected);
  });
  it.each([
    ['the only selected line', [add(2), add(2)], null],
    ['the first line of a range', [add(2), add(3), add(2)], { side: 'additions', startLine: 2, endLine: 2 }],
  ] as const)('a tap on %s', (_name, taps, expected) => {
    const result = pick([...taps]);
    expect(result && { side: result.side, startLine: result.startLine, endLine: result.endLine }).toEqual(expected);
  });
  it.each([
    ['additions', { side: 'additions', startLine: 1, endLine: 3, anchor: add(1) }, [' keep', '+added line', '+second']],
    ['deletions', { side: 'deletions', startLine: 1, endLine: 2, anchor: del(2) }, [' keep', '-gone line']],
    ['both sides', { side: 'deletions', startLine: 2, endSide: 'additions', endLine: 3, anchor: del(2) }, ['-gone line', '+added line', '+second']],
  ] as const)('highlights the lines of a %s range', (_name, selection, expected) => {
    const lines = parseUnifiedDiff(patch);
    const marked = selectedLines(lines, selection as LineSelection);
    expect(lines.filter((line) => marked.has(line)).map((line) => `${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}${line.text}`)).toEqual(expected);
  });
});

describe('line comments in the Changes view', () => {
  it.each([
    ['a range of added lines', ['Added line 2: added line', 'Added line 3: second'], 'New comment · Lines 2-3',
      { side: 'additions', startLine: 2, endLine: 3, code: ['added line', 'second'] }, 'Lines 2-3 · draft, not sent'],
    ['a removed line', ['Removed line 2: gone line'], 'New comment · Line 2 of the old file (removed)',
      { side: 'deletions', startLine: 2, endLine: 2, code: ['gone line'] }, 'Line 2 of the old file (removed) · draft, not sent'],
    ['removed lines into added ones', ['Removed line 2: gone line', 'Added line 3: second'], 'New comment · From line 2 of the old file to line 3 of the new file',
      { side: 'deletions', startLine: 2, endSide: 'additions', endLine: 3, code: ['-gone line', '+added line', '+second'] },
      'From line 2 of the old file to line 3 of the new file · draft, not sent'],
  ])('adds a draft on %s with its code quoted', async (_name, taps, label, expected, cardLabel) => {
    await openChanges();
    await openFile();
    for (const tap of taps) await tapLine(tap);
    expect(screen.getByText(label)).toBeVisible();
    await writeAndAdd('Make this clearer');
    expect(screen.queryByTestId('diff-comment-composer')).toBeNull();
    expect(diffComments.list('session-one')).toEqual([expect.objectContaining({ path: 'src/app.ts', scope: 'combined', text: 'Make this clearer', ...expected })]);
    expect(within(screen.getByTestId('diff-comment')).getByText(cardLabel)).toBeVisible();
    expect(screen.getByText('1 comment ready to send')).toBeVisible();
    expect(api().sendMessage).not.toHaveBeenCalled();
  });
  it('marks the selected lines and clears the selection on a second tap of the same line', async () => {
    await openChanges();
    await openFile();
    await tapLine('Added line 2: added line');
    expect(screen.getByRole('button', { name: 'Added line 2: added line' })).toBeSelected();
    expect(screen.getByRole('button', { name: 'Added line 3: second' })).toHaveProp('accessibilityHint', 'Double tap to select up to this line.');
    await tapLine('Added line 2: added line');
    expect(screen.queryByTestId('diff-comment-composer')).toBeNull();
    expect(screen.getByRole('button', { name: 'Added line 2: added line' })).toHaveProp('accessibilityHint', 'Double tap to comment.');
  });
  it('does not add an empty draft, and Cancel drops the composer', async () => {
    await openChanges();
    await openFile();
    await tapLine('Line 1: keep');
    expect(screen.getByRole('button', { name: 'Add comment' })).toBeDisabled();
    await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('diff-comment-composer')).toBeNull();
    expect(diffComments.list('session-one')).toEqual([]);
  });
  it('edits and deletes a draft', async () => {
    diffComments.set('session-one', [draft()]);
    await openChanges();
    expect(await screen.findByTestId('file-comment-count')).toHaveTextContent('1');
    await openFile();
    await fireEvent.press(screen.getByRole('button', { name: 'Edit the comment' }));
    expect(screen.getByText('Edit comment · Line 2')).toBeVisible();
    await writeAndAdd('Use a better name', 'Save');
    expect(diffComments.list('session-one')).toEqual([draft({ text: 'Use a better name' })]);
    expect(screen.getByText('Use a better name')).toBeVisible();
    await fireEvent.press(screen.getByRole('button', { name: 'Delete the comment' }));
    expect(diffComments.list('session-one')).toEqual([]);
    expect(screen.queryByTestId('comment-bar')).toBeNull();
  });
  it.each([
    [false, 'Sent to the agent.'],
    [true, 'Queued. It runs when the current turn ends.'],
  ])('sends every draft as one message (queued: %s) and clears the sent drafts', async (queued, toast) => {
    const drafts = [draft(), draft({ id: 'c2', path: 'README.md', startLine: 1, endLine: 4, text: 'Add a section', code: ['# Title'] })];
    diffComments.set('session-one', drafts);
    api().sendMessage.mockResolvedValueOnce({ queued });
    await openChanges();
    expect(await screen.findByText('2 comments ready to send')).toBeVisible();
    await fireEvent.press(screen.getByRole('button', { name: 'Send to agent' }));
    await waitFor(() => expect(api().sendMessage).toHaveBeenCalledTimes(1));
    expect(api().sendMessage).toHaveBeenCalledWith('chat-one', { text: formatDiffCommentsMessage(drafts) });
    expect(await screen.findByText(toast)).toBeVisible();
    expect(diffComments.list('session-one')).toEqual([]);
    expect(screen.queryByTestId('comment-bar')).toBeNull();
  });
  it('adds and sends from the composer, making a chat when the session has none', async () => {
    mockActive.api.workbenches.get.mockResolvedValue(session({ chats: [] }) as Workbench);
    await openChanges();
    await openFile();
    await tapLine('Added line 3: second');
    await writeAndAdd('Remove this', 'Add and send');
    await waitFor(() => expect(api().sendMessage).toHaveBeenCalledTimes(1));
    expect(api().createChat).toHaveBeenCalledWith('session-one');
    const [chatId, input] = api().sendMessage.mock.calls[0] as [string, { text: string }];
    expect(chatId).toBe('chat-new');
    expect(input.text).toContain('**Line 3**');
    expect(input.text).toContain('> Remove this');
    await waitFor(() => expect(diffComments.list('session-one')).toEqual([]));
  });
  it.each([
    ['an error', new Error('Network down'), ['Could not send the comments', 'Network down']],
    ['a box refusal', { status: 402, code: 'usage_exhausted', details: { notice: { message: 'No box-hours left.' } } }, ['Out of box-hours', 'No box-hours left.', expect.any(Array)]],
  ])('keeps the drafts when the send fails with %s', async (_name, failure, alertArgs) => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    diffComments.set('session-one', [draft()]);
    api().sendMessage.mockRejectedValueOnce(failure);
    await openChanges();
    await fireEvent.press(await screen.findByRole('button', { name: 'Send to agent' }));
    await waitFor(() => expect(alert).toHaveBeenCalledWith(...alertArgs));
    expect(diffComments.list('session-one')).toEqual([draft()]);
    expect(screen.getByText('1 comment ready to send')).toBeVisible();
  });
  it('keeps a draft added while the send runs', async () => {
    let finish!: (value: { queued: boolean }) => void;
    api().sendMessage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    diffComments.set('session-one', [draft()]);
    await openChanges();
    await fireEvent.press(await screen.findByRole('button', { name: 'Send to agent' }));
    await waitFor(() => expect(api().sendMessage).toHaveBeenCalled());
    await act(async () => { diffComments.add('session-one', draft({ id: 'late' })); finish({ queued: false }); });
    await waitFor(() => expect(diffComments.list('session-one').map((c) => c.id)).toEqual(['late']));
  });
  it.each([
    ['uncommitted', 'Uncommitted', ['no scope']],
    ['committed', 'Committed on this branch', ['committed one', 'no scope']],
  ])('shows only the drafts of the %s diff', async (_scope, group, texts) => {
    api().changes.mockResolvedValue(split);
    diffComments.set('session-one', [
      draft({ id: 'a', scope: 'committed', text: 'committed one' }), draft({ id: 'b', scope: undefined, text: 'no scope' }),
    ]);
    await openChanges();
    await screen.findByRole('button', { name: /^Uncommitted/ });
    // Each group lists the file; the index follows the group order.
    const rows = await screen.findAllByRole('button', { name: /^Modified: src\/app\.ts/ });
    const row = rows[group === 'Uncommitted' ? 0 : 1];
    expect(within(row).getByTestId('file-comment-count')).toHaveTextContent(String(texts.length));
    await fireEvent.press(row);
    await screen.findByLabelText('Added line 2: added line');
    expect(screen.getAllByTestId('diff-comment').map((card) => within(card).queryByText(/one|scope/)?.props.children)).toEqual(texts);
  });
  it('lists the drafts in the bar, opens a draft file, and discards all', async () => {
    diffComments.set('session-one', [draft({ path: 'README.md', startLine: 1, endLine: 1, text: 'Add a section', scope: undefined })]);
    api().diff.mockImplementation(async (_id: string, path: string) => ({ patch: patch.replaceAll('src/app.ts', path) }));
    await openChanges();
    await fireEvent.press(await screen.findByRole('button', { name: '1 comment ready to send' }));
    await fireEvent.press(screen.getByRole('button', { name: 'README.md: Line 1. Add a section' }));
    await waitFor(() => expect(api().diff).toHaveBeenCalledWith('session-one', 'README.md', 'combined', {}));
    expect(await screen.findByText('Add a section')).toBeVisible();
    await fireEvent.press(screen.getByRole('button', { name: '1 comment ready to send' }));
    await fireEvent.press(screen.getByRole('button', { name: 'Discard all' }));
    expect(diffComments.list('session-one')).toEqual([]);
    expect(screen.queryByTestId('comment-bar')).toBeNull();
  });
});
