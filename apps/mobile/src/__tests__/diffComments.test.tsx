import {
  commentsForFile, diffCommentOpenScope, formatDiffCommentsMessage, type DiffComment, type Workbench, type WorkbenchDiffScope,
} from '@talyn/shared';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Alert } from 'react-native';

import { parseUnifiedDiff } from '../features/sessions/changes';
import {
  DIFF_COMMENTS_KEY, diffComments, DiffCommentStore, nextSelection, selectedLines, type LineSelection,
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
  removeItem: jest.fn(async (key: string) => { mockSaved.delete(key); }),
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
    return { values, storage: {
      getItem: jest.fn(async (key: string) => values.get(key) ?? null),
      setItem: jest.fn(async (key: string, value: string) => { values.set(key, value); }),
      removeItem: jest.fn(async (key: string) => { values.delete(key); }),
    } };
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
    ['a failed write', () => ({ getItem: async () => null, setItem: async () => { throw new Error('full'); }, removeItem: async () => {} })],
    ['a failed read', () => ({ getItem: async () => { throw new Error('busy'); }, setItem: async () => {}, removeItem: async () => {} })],
    ['corrupt data', () => ({ getItem: async () => '{', setItem: async () => {}, removeItem: async () => {} })],
    ['a failed remove', () => ({ getItem: async () => null, setItem: async () => {}, removeItem: async () => { throw new Error('busy'); } })],
  ])('keeps working with %s', async (_name, device) => {
    const store = new DiffCommentStore(device);
    await store.load();
    store.add('session-one', draft());
    expect(store.list('session-one')).toEqual([draft()]);
    await store.clear();
    expect(store.list('session-one')).toEqual([]);
  });
  it('does not write over the device copy when it could not be read, and writes after a later read works', async () => {
    const { values, storage: device } = storage();
    const other = { 'session-two': [draft({ id: 'c2' })] };
    values.set(DIFF_COMMENTS_KEY, JSON.stringify(other));
    device.getItem.mockRejectedValueOnce(new Error('busy'));
    const store = new DiffCommentStore(() => device);
    store.add('session-one', draft());
    await flush();
    expect(device.setItem).not.toHaveBeenCalled();
    expect(JSON.parse(values.get(DIFF_COMMENTS_KEY)!)).toEqual(other);
    store.add('session-one', draft({ id: 'c3' }));
    await flush();
    expect(JSON.parse(values.get(DIFF_COMMENTS_KEY)!)).toEqual({ ...other, 'session-one': [draft(), draft({ id: 'c3' })] });
    expect(store.list('session-two')).toEqual(other['session-two']);
  });
  it('clear deletes the drafts in memory and on the device', async () => {
    const { values, storage: device } = storage();
    values.set(DIFF_COMMENTS_KEY, JSON.stringify({ 'session-two': [draft({ id: 'c2' })] }));
    const store = new DiffCommentStore(() => device);
    await store.load();
    store.add('session-one', draft());
    await flush();
    const listener = jest.fn();
    store.subscribe(listener);
    await store.clear();
    expect(listener).toHaveBeenCalled();
    expect([store.list('session-one'), store.list('session-two')]).toEqual([[], []]);
    expect(device.removeItem).toHaveBeenCalledWith(DIFF_COMMENTS_KEY);
    expect(values.has(DIFF_COMMENTS_KEY)).toBe(false);
  });
  it('clear drops a read that started before it', async () => {
    const { values, storage: device } = storage();
    values.set(DIFF_COMMENTS_KEY, JSON.stringify({ 'session-two': [draft({ id: 'c2' })] }));
    let release!: () => void;
    device.getItem.mockImplementationOnce(async (key: string) => { await new Promise<void>((resolve) => { release = resolve; }); return values.get(key) ?? null; });
    const store = new DiffCommentStore(() => device);
    const loading = store.load();
    await store.clear();
    release();
    await loading;
    store.add('session-one', draft());
    await flush();
    expect(store.list('session-two')).toEqual([]);
    expect(JSON.parse(values.get(DIFF_COMMENTS_KEY)!)).toEqual({ 'session-one': [draft()] });
  });
});

describe('commentsForFile', () => {
  const list = [draft({ id: 'a', scope: 'committed' }), draft({ id: 'b', scope: 'uncommitted' }), draft({ id: 'c', scope: undefined }), draft({ id: 'd', path: 'other.ts' })];
  const both: WorkbenchDiffScope[] = ['uncommitted', 'committed'];
  it.each([
    ['committed', both, ['a', 'c']],
    ['uncommitted', both, ['b', 'c']],
    ['combined', ['combined'], ['a', 'b', 'c']],
    ['committed', ['committed'], ['a', 'b', 'c']],
    ['uncommitted', ['uncommitted'], ['a', 'b', 'c']],
  ] as const)('shows in the %s diff (file in %j) its own drafts, drafts with no scope and drafts whose diff lost the file', (scope, fileScopes, ids) => {
    expect(commentsForFile(list, 'src/app.ts', scope, fileScopes).map((c) => c.id)).toEqual(ids);
  });
  it.each([
    ['uncommitted', both, 'uncommitted'],
    ['uncommitted', ['committed'], 'committed'],
    [undefined, both, 'uncommitted'],
    ['committed', [], null],
  ] as const)('opens a %s draft (file in %j) in the %s diff', (scope, fileScopes, expected) => {
    expect(diffCommentOpenScope(draft({ scope }), fileScopes)).toBe(expected);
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
  it('keeps only a capped quote of a long range', async () => {
    const long = 'x'.repeat(400);
    const body = [long, ...Array.from({ length: 24 }, (_, i) => `line ${i + 2}`)];
    api().diff.mockResolvedValue({ patch: ['diff --git a/src/app.ts b/src/app.ts', '@@ -0,0 +1,25 @@', ...body.map((line) => `+${line}`)].join('\n') });
    await openChanges();
    await fireEvent.press((await screen.findAllByRole('button', { name: /^Modified: src\/app\.ts/ }))[0]);
    await fireEvent.press(await screen.findByRole('button', { name: `Added line 1: ${long}` }));
    await tapLine('Added line 25: line 25');
    await writeAndAdd('Split this up');
    const [saved] = diffComments.list('session-one');
    expect(saved.code).toHaveLength(20);
    expect(saved.code![0]).toBe(`${'x'.repeat(300)}…`);
    expect(saved.code![19]).toBe('line 20');
    expect(saved.codeLines).toBe(25);
  });
  it('keeps the open comment through an agent commit, and quotes the code that was selected', async () => {
    await openChanges();
    await openFile();
    await tapLine('Added line 2: added line');
    await fireEvent.changeText(screen.getByLabelText('Line comment'), 'Half typed');
    api().changes.mockResolvedValue({ ...combined, headSha: 'next' });
    api().diff.mockResolvedValue({ patch: patch.replace('+added line', '+edited line') });
    await act(async () => {
      mockActive.api.workbenches.get.mockResolvedValue(session({ changesEtag: 'next' }) as Workbench);
      mockActive.store.refresh('workbench', 'session-one');
    });
    expect(await screen.findByLabelText('Added line 2: edited line')).toBeVisible();
    expect(api().diff).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Added line 2: edited line' })).toBeSelected();
    expect(screen.getByLabelText('Line comment')).toHaveProp('value', 'Half typed');
    await fireEvent.press(screen.getByRole('button', { name: 'Add comment' }));
    expect(diffComments.list('session-one')).toEqual([expect.objectContaining({ text: 'Half typed', startLine: 2, code: ['added line'] })]);
    expect(within(screen.getByTestId('diff-comment')).getByText('The code here changed after this comment.')).toBeVisible();
  });
  it.each([
    ['still holds', ['added line'], false],
    ['no longer holds', ['old text'], true],
    ['has no quote of', undefined, false],
  ])('notes a draft only when its lines %s its code', async (_name, code, moved) => {
    diffComments.set('session-one', [draft({ code })]);
    await openChanges();
    await openFile();
    const card = screen.getByTestId('diff-comment');
    expect(within(card).queryByText('The code here changed after this comment.') !== null).toBe(moved);
  });
  it.each([
    ['the session is archived', () => { mockActive.api.workbenches.get.mockResolvedValue(session({ archivedAt: '2026-11-09T10:00:00Z' }) as Workbench); }],
    ['a send runs', () => { api().sendMessage.mockImplementation(() => new Promise(() => {})); diffComments.set('session-one', [draft({ id: 'sending' })]); }],
  ])('turns off Add and send while %s, but Add comment still works', async (name, setup) => {
    setup();
    await openChanges();
    if (name === 'a send runs') {
      await fireEvent.press(await screen.findByRole('button', { name: 'Send to agent' }));
      await waitFor(() => expect(api().sendMessage).toHaveBeenCalled());
    }
    await openFile();
    await tapLine('Added line 3: second');
    await fireEvent.changeText(screen.getByLabelText('Line comment'), 'Later');
    expect(screen.getByRole('button', { name: 'Add and send' })).toBeDisabled();
    await fireEvent.press(screen.getByRole('button', { name: 'Add comment' }));
    expect(diffComments.list('session-one').map((c) => c.text)).toContain('Later');
    expect(api().sendMessage.mock.calls.length).toBeLessThanOrEqual(1);
  });
  it('shows an uncommitted draft after the agent commits the file, and opens it from the bar', async () => {
    api().changes.mockResolvedValue({ ...combined, uncommitted: [], committed: [appFile] });
    diffComments.set('session-one', [draft({ scope: 'uncommitted', text: 'From before the commit' })]);
    await openChanges();
    const row = await screen.findByRole('button', { name: /^Modified: src\/app\.ts/ });
    expect(within(row).getByTestId('file-comment-count')).toHaveTextContent('1');
    await fireEvent.press(screen.getByRole('button', { name: '1 comment ready to send' }));
    await fireEvent.press(screen.getByRole('button', { name: 'src/app.ts: Line 2. From before the commit' }));
    await waitFor(() => expect(api().diff).toHaveBeenCalledWith('session-one', 'src/app.ts', 'committed', {}));
    expect(within(await screen.findByTestId('diff-comment')).getByText('From before the commit')).toBeVisible();
  });
  it('does nothing when the bar opens a draft on a file no diff has now', async () => {
    diffComments.set('session-one', [draft({ path: 'gone.ts', text: 'Old file' })]);
    await openChanges();
    await screen.findByRole('button', { name: /^Modified: src\/app\.ts/ });
    await fireEvent.press(screen.getByRole('button', { name: '1 comment ready to send' }));
    await fireEvent.press(screen.getByRole('button', { name: 'gone.ts: Line 2. Old file' }));
    expect(api().diff).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /^Modified: src\/app\.ts/ })).toBeVisible();
  });
  it('shows the drafts bar with the merged notice, and sends from it', async () => {
    mockActive.api.workbenches.get.mockResolvedValue(session({ pr: { number: 42, state: 'merged', url: 'https://github.com/example/project/pull/42' } as never }));
    diffComments.set('session-one', [draft()]);
    api().sendMessage.mockResolvedValueOnce({ queued: false });
    await openChanges();
    expect(await screen.findByText('PR #42 merged. Its changes are in main.')).toBeVisible();
    expect(screen.getByTestId('comment-bar')).toBeVisible();
    await fireEvent.press(screen.getByRole('button', { name: 'Send to agent' }));
    await waitFor(() => expect(api().sendMessage).toHaveBeenCalledWith('chat-one', { text: formatDiffCommentsMessage([draft()]) }));
    await waitFor(() => expect(diffComments.list('session-one')).toEqual([]));
  });
  it('shows the branch diff when a draft is opened from the bar after a merge', async () => {
    mockActive.api.workbenches.get.mockResolvedValue(session({ pr: { number: 42, state: 'merged', url: 'https://github.com/example/project/pull/42' } as never }));
    diffComments.set('session-one', [draft()]);
    await openChanges();
    await fireEvent.press(await screen.findByRole('button', { name: '1 comment ready to send' }));
    await fireEvent.press(screen.getByRole('button', { name: 'src/app.ts: Line 2. Rename this' }));
    await waitFor(() => expect(api().changes).toHaveBeenCalled());
    expect(await screen.findByRole('button', { name: /^Modified: src\/app\.ts/ })).toBeVisible();
  });
});

describe('large change lists', () => {
  const manyFiles = Array.from({ length: 205 }, (_, i) => ({ ...appFile, path: `file-${i}.ts` }));

  it('replaces pages and keeps the page after viewing a diff', async () => {
    api().changes.mockResolvedValue({ ...combined, files: manyFiles });
    await openChanges();
    await screen.findByText('1–100 of 205');
    expect(screen.getAllByRole('button', { name: /^Modified: file-/ })).toHaveLength(100);
    expect(api().diff).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.queryByRole('button', { name: /^Modified: file-0\.ts/ })).toBeNull();
    expect(screen.getByText('101–200 of 205')).toBeVisible();
    await fireEvent.press(screen.getByRole('button', { name: /^Modified: file-100\.ts/ }));
    await screen.findByLabelText('Added line 2: added line');
    await fireEvent.press(screen.getByRole('button', { name: 'All changed files' }));
    expect(screen.getByText('101–200 of 205')).toBeVisible();
    await fireEvent.press(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getAllByRole('button', { name: /^Modified: file-/ })).toHaveLength(5);
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
    await fireEvent.press(screen.getByRole('button', { name: 'Previous page' }));
    expect(screen.getByText('101–200 of 205')).toBeVisible();
  });

  it('pages split groups independently and shows full totals', async () => {
    api().changes.mockResolvedValue({ ...combined, files: manyFiles, uncommitted: manyFiles, committed: manyFiles });
    await openChanges();
    await screen.findAllByText('1–100 of 205');
    expect(screen.getAllByRole('button', { name: /^Modified: file-/ })).toHaveLength(200);
    await fireEvent.press(screen.getAllByRole('button', { name: 'Next page' })[0]);
    expect(screen.getByText('101–200 of 205')).toBeVisible();
    expect(screen.getByText('1–100 of 205')).toBeVisible();
    expect(screen.getAllByText('205 files')).toHaveLength(2);
  });
});
