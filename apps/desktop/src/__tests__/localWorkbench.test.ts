/**
 * @jest-environment jsdom
 */
import type {
  AgentEventDraft,
  Workbench,
  WorkbenchChat,
  WorkbenchEvent,
  WorkbenchLocalBridge,
  WorkbenchTurnOutcome,
} from '@talyn/shared';
import { createLocalWorkbench, LocalTurnController, stopLocalWorkbench } from '../renderer/lib/localWorkbench';
import { api as realApi } from '../renderer/lib/api';
import { useWorkbenchStore } from '../renderer/stores/workbenches';
import { userMessageText } from '../renderer/lib/workbenchFormat';
import { toast } from '../renderer/stores/toast';

jest.mock('../renderer/lib/supabase', () => ({
  isSupabaseConfigured: () => false,
  supabase: null,
}));
jest.mock('../renderer/stores/toast', () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

type TurnEventCb = Parameters<WorkbenchLocalBridge['onTurnEvent']>[0];
type TurnEndCb = Parameters<WorkbenchLocalBridge['onTurnEnd']>[0];

function makeBridge() {
  let onEvent: TurnEventCb | null = null;
  let onEnd: TurnEndCb | null = null;
  const bridge = {
    startTurn: jest.fn(async () => {}),
    cancelTurn: jest.fn(async () => {}),
    exec: jest.fn(async (_path: string, steps: Array<{ argv: string[] }>) => {
      if (steps[0]?.argv.includes('--absolute-git-dir')) return { exitCode: 0, stdout: '/repo/.git\n', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    }),
    onTurnEvent: jest.fn((cb: TurnEventCb) => {
      onEvent = cb;
      return () => {
        onEvent = null;
      };
    }),
    onTurnEnd: jest.fn((cb: TurnEndCb) => {
      onEnd = cb;
      return () => {
        onEnd = null;
      };
    }),
    scripts: { onFrame: jest.fn(() => () => {}), run: jest.fn(), stop: jest.fn() },
  };
  return {
    bridge: bridge as unknown as WorkbenchLocalBridge & typeof bridge,
    emit: (chatId: string, turn: number, event: AgentEventDraft) => onEvent?.({ chatId, turn, event }),
    end: (chatId: string, turn: number, outcome: Partial<WorkbenchTurnOutcome> = {}) =>
      onEnd?.({ chatId, turn, sessionId: null, isError: false, resultText: '', cancelled: false, ...outcome }),
  };
}

function makeApi() {
  return {
    uploadLocalEvents: jest.fn(async (_chatId: string, events: WorkbenchEvent[]) => ({ stored: events.length })),
    updateLocalChat: jest.fn(async (chatId: string, input: { status: WorkbenchChat['status']; agentSessionId?: string | null }) => ({
      ...chat(),
      id: chatId,
      status: input.status,
      agentSessionId: input.agentSessionId ?? null,
    })),
    createPullRequest: jest.fn(async (_id: string, _input: unknown) => ({
      workbench: { ...WB, pullRequestId: 'pr-12' },
      pullRequest: { number: 12, url: 'https://github.com/acme/app/pull/12' },
      existing: false,
    })),
    adoptPullRequest: jest.fn(
      async (
        _id: string,
        _head?: { sha?: string; branch?: string }
      ): Promise<{ workbench: Workbench; pullRequest: { number: number; url: string; headRef: string } | null }> => ({
        workbench: WB,
        pullRequest: null,
      })
    ),
    removeQueuedMessage: jest.fn(async (chatId: string, messageId: string) => {
      const held = useWorkbenchStore.getState().chats.wb1?.find((c) => c.id === chatId) ?? chat({ id: chatId });
      return { ...held, queuedMessages: held.queuedMessages.filter((m) => m.id !== messageId) };
    }),
  };
}

const WB: Workbench = {
  id: 'wb1',
  workspaceId: 'ws1',
  repositoryId: 'r1',
  repoFullName: 'acme/app',
  name: 'lisbon',
  branch: 'lisbon',
  baseBranch: 'main',
  runtime: 'local',
  agent: 'claude',
  deviceId: 'dev1',
  localPath: '/work/lisbon',
  sandboxId: null,
  sandboxState: 'none',
  status: 'ready',
  pullRequestId: null,
  settings: {},
  diffStat: null,
  archivedAt: null,
  createdAt: '2026-10-13T00:00:00Z',
  updatedAt: '2026-10-13T00:00:00Z',
};

function chat(over: Partial<WorkbenchChat> = {}): WorkbenchChat {
  return {
    id: 'c1',
    workbenchId: 'wb1',
    title: 'Chat',
    agent: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'high',
    planMode: false,
    agentSessionId: null,
    status: 'idle',
    queuedMessages: [],
    createdAt: '2026-10-13T00:00:00Z',
    updatedAt: '2026-10-13T00:00:00Z',
    ...over,
  };
}

const initial = useWorkbenchStore.getState();

function setup(history: WorkbenchEvent[] = [], extra: Partial<ConstructorParameters<typeof LocalTurnController>[0]> = {}) {
  useWorkbenchStore.setState(initial, true);
  const store = useWorkbenchStore.getState();
  store.setWorkspace('ws1');
  store.upsertWorkbench(WB);
  store.upsertChat(chat());
  store.appendEvents('c1', history);
  const timers: Array<() => void> = [];
  const { bridge, emit, end } = makeBridge();
  const api = makeApi();
  const loadHistory = jest.fn(async () => {});
  const controller = new LocalTurnController({
    bridge,
    api,
    loadHistory,
    ...extra,
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => {},
  });
  const stop = controller.start();
  const tick = async () => {
    const pending = timers.splice(0);
    for (const fn of pending) fn();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { controller, bridge, api, emit, end, tick, stop, loadHistory };
}

const seqs = () => (useWorkbenchStore.getState().chatEvents.c1?.events ?? []).map((e) => e.seq);
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('LocalTurnController', () => {
  it('numbers events after the stored history and starts the next turn', async () => {
    const history = [1, 2, 3].map((seq) => ({ chatId: 'c1', seq, turn: 1, event: { seq, type: 'assistant' } }));
    const { controller, bridge, loadHistory } = setup(history);

    await controller.send(WB, chat(), { text: 'next step' });

    expect(loadHistory).toHaveBeenCalledWith('c1');
    expect(seqs()).toEqual([1, 2, 3, 4]);
    const userEvent = useWorkbenchStore.getState().chatEvents.c1.events[3];
    expect(userEvent.turn).toBe(2);
    expect(userMessageText(userEvent.event)).toBe('next step');
    expect(bridge.startTurn).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'c1', turn: 2, path: '/work/lisbon', prompt: 'next step', model: 'claude-sonnet-5-5', effort: 'high' })
    );
  });

  it.each([
    ['the text when it applies', 'Use tabs.', 'Use tabs.'],
    ['null when none applies, so the file is removed', null, null],
  ])('hands the bridge the repository instructions: %s', async (_name, loaded, sent) => {
    const repositoryInstructions = jest.fn(async () => loaded);
    const { controller, bridge } = setup([], { repositoryInstructions });
    await controller.send(WB, chat(), { text: 'go' });
    expect(repositoryInstructions).toHaveBeenCalledWith('r1', 'claude');
    expect(bridge.startTurn).toHaveBeenCalledWith(expect.objectContaining({ repositoryInstructions: sent }));
  });

  it('leaves the field out when the instructions could not be read, so the files stay', async () => {
    const { controller, bridge } = setup([], { repositoryInstructions: async () => undefined });
    await controller.send(WB, chat(), { text: 'go' });
    const [input] = bridge.startTurn.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(input).not.toHaveProperty('repositoryInstructions');
  });

  it('hands the Claude co-author choice to the bridge', async () => {
    const claudeCoAuthoredBy = jest.fn(() => false);
    const { controller, bridge } = setup([], { claudeCoAuthoredBy });
    await controller.send(WB, chat(), { text: 'go' });
    expect(claudeCoAuthoredBy).toHaveBeenCalledWith('ws1');
    expect(bridge.startTurn).toHaveBeenCalledWith(expect.objectContaining({ claudeCoAuthoredBy: false }));
  });

  it('takes a checkpoint before the turn, outside the working tree', async () => {
    const { controller, bridge } = setup();
    await controller.send(WB, chat(), { text: 'go' });
    const calls = bridge.exec.mock.calls.map((c) => c[1] as Array<{ argv: string[]; env?: Record<string, string> }>);
    const create = calls.find((steps) => steps.some((s) => s.argv.includes('update-ref')));
    expect(create).toBeDefined();
    expect(create?.some((s) => s.argv.includes('refs/talyn/checkpoints/c1/1'))).toBe(true);
    expect(create?.find((s) => s.env?.GIT_INDEX_FILE)?.env?.GIT_INDEX_FILE).toBe('/repo/.git/talyn-checkpoint-index');
  });

  it('continues seq across turn events and batches the upload', async () => {
    const { controller, api, emit, tick } = setup();
    await controller.send(WB, chat(), { text: 'go' });
    emit('c1', 1, { type: 'system', subtype: 'init', session_id: 's1' } as AgentEventDraft);
    emit('c1', 1, { type: 'assistant', message: { content: [] } } as AgentEventDraft);
    expect(seqs()).toEqual([1, 2, 3]);
    expect(api.uploadLocalEvents).not.toHaveBeenCalled();

    await tick();
    expect(api.uploadLocalEvents).toHaveBeenCalledTimes(1);
    const [chatId, uploaded] = api.uploadLocalEvents.mock.calls[0];
    expect(chatId).toBe('c1');
    expect(uploaded.map((e: WorkbenchEvent) => e.seq)).toEqual([1, 2, 3]);
    expect(uploaded.every((e: WorkbenchEvent) => e.event.seq === e.seq)).toBe(true);
  });

  it('reports the session id once, when the stream first names it', async () => {
    const { controller, api, emit } = setup();
    await controller.send(WB, chat(), { text: 'go' });
    emit('c1', 1, { type: 'system', subtype: 'init', session_id: 's1' } as AgentEventDraft);
    emit('c1', 1, { type: 'assistant', session_id: 's1' } as AgentEventDraft);
    await settle();
    const withSession = api.updateLocalChat.mock.calls.filter((c) => c[1].agentSessionId === 's1');
    expect(withSession).toHaveLength(1);
  });

  it('queues a message sent while a turn runs, then drains it when the turn ends', async () => {
    const { controller, bridge, end } = setup();
    await controller.send(WB, chat(), { text: 'first' });
    const res = await controller.send(WB, chat({ status: 'running' }), { text: 'second' });
    expect(res.queued).toBe(true);
    expect(useWorkbenchStore.getState().localQueues.c1.map((m) => m.text)).toEqual(['second']);
    expect(bridge.startTurn).toHaveBeenCalledTimes(1);

    end('c1', 1, { sessionId: 's1' });
    await settle();
    await settle();

    expect(bridge.startTurn).toHaveBeenCalledTimes(2);
    expect(bridge.startTurn).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: 'second', turn: 2, resumeSessionId: 's1' }));
    expect(useWorkbenchStore.getState().localQueues.c1).toEqual([]);
  });

  it.each([
    ['a clean end', { isError: false, cancelled: false }, 'idle'],
    ['an error', { isError: true, cancelled: false }, 'error'],
    ['a cancel', { isError: true, cancelled: true }, 'idle'],
  ])('flushes and reports the status after %s', async (_n, outcome, status) => {
    const { controller, api, emit, end } = setup();
    await controller.send(WB, chat(), { text: 'go' });
    emit('c1', 1, { type: 'result', subtype: 'success' } as AgentEventDraft);
    end('c1', 1, outcome);
    await settle();
    expect(api.uploadLocalEvents).toHaveBeenCalled();
    expect(api.updateLocalChat).toHaveBeenLastCalledWith('c1', expect.objectContaining({ status }));
    expect(controller.isRunning('c1')).toBe(false);
  });

  it('Stop on a chat left running by an app that quit mid-turn reports it idle', async () => {
    const { controller, bridge, api } = setup();
    useWorkbenchStore.getState().upsertChat(chat({ status: 'running' }));
    await controller.cancel('c1');
    expect(bridge.cancelTurn).toHaveBeenCalledWith('c1');
    expect(api.updateLocalChat).toHaveBeenCalledWith('c1', { status: 'idle' });
    expect(useWorkbenchStore.getState().chats.wb1?.find((c) => c.id === 'c1')?.status).toBe('idle');
  });

  it('Stop on a turn this app runs leaves the status to the turn end', async () => {
    const { controller, api } = setup();
    await controller.send(WB, chat(), { text: 'go' });
    api.updateLocalChat.mockClear();
    await controller.cancel('c1');
    expect(api.updateLocalChat).not.toHaveBeenCalledWith('c1', { status: 'idle' });
  });

  it('cuts a large backlog into uploads the backend accepts, and keeps the rest after a failure', async () => {
    const { controller, api, emit, tick } = setup();
    await controller.send(WB, chat(), { text: 'go' });
    for (let i = 0; i < 1199; i++) emit('c1', 1, { type: 'stream_event' } as AgentEventDraft);
    api.uploadLocalEvents.mockResolvedValueOnce({ stored: 500 }).mockRejectedValueOnce(new Error('offline'));
    await tick();
    expect(api.uploadLocalEvents.mock.calls.map((c) => c[1].length)).toEqual([500, 500]);
    await tick();
    const sizes = api.uploadLocalEvents.mock.calls.map((c) => c[1].length);
    expect(sizes.slice(2)).toEqual([500, 200]);
    expect(api.uploadLocalEvents.mock.calls[2][1][0].seq).toBe(501);
  });

  it('keeps uploading after the backend refuses one event for good', async () => {
    const { controller, api, emit, tick } = setup();
    await controller.send(WB, chat(), { text: 'go' });
    emit('c1', 1, { type: 'assistant', text: 'x'.repeat(400 * 1024) } as AgentEventDraft);
    emit('c1', 1, { type: 'assistant' } as AgentEventDraft);
    const refused = Object.assign(new Error('Payload too large'), { status: 413 });
    api.uploadLocalEvents.mockImplementation(async (_chatId: string, events: WorkbenchEvent[]) => {
      if (events.some((e) => JSON.stringify(e).length > 300 * 1024)) throw refused;
      return { stored: events.length };
    });
    await tick();
    await tick();
    const uploaded = api.uploadLocalEvents.mock.calls.flatMap((c) => c[1].map((e: WorkbenchEvent) => e.seq));
    expect(uploaded).toEqual(expect.arrayContaining([1, 3]));
    expect(api.uploadLocalEvents.mock.calls.length).toBe(3);
  });

  it('puts a failed upload back and retries it on the next tick', async () => {
    const { controller, api, emit, tick } = setup();
    api.uploadLocalEvents.mockRejectedValueOnce(new Error('offline'));
    await controller.send(WB, chat(), { text: 'go' });
    emit('c1', 1, { type: 'assistant' } as AgentEventDraft);
    await tick();
    emit('c1', 1, { type: 'assistant' } as AgentEventDraft);
    await tick();
    expect(api.uploadLocalEvents).toHaveBeenCalledTimes(2);
    expect(api.uploadLocalEvents.mock.calls[1][1].map((e: WorkbenchEvent) => e.seq)).toEqual([1, 2, 3]);
  });

  it('records a spawn failure in the transcript and ends the turn as an error', async () => {
    const { controller, bridge, api } = setup();
    bridge.startTurn.mockRejectedValueOnce(new Error('claude: command not found'));
    await controller.send(WB, chat(), { text: 'go' });
    const events = useWorkbenchStore.getState().chatEvents.c1.events;
    expect(events[events.length - 1].event).toMatchObject({ type: 'system', subtype: 'spawn_error', text: 'claude: command not found' });
    expect(api.updateLocalChat).toHaveBeenLastCalledWith('c1', expect.objectContaining({ status: 'error' }));
  });

  it.each([
    ['an error end with text', { isError: true, cancelled: false, resultText: 'claude: auth failed' }, true],
    ['a cancel', { isError: true, cancelled: true, resultText: 'killed' }, false],
    ['a clean end', { isError: false, cancelled: false, resultText: 'done' }, false],
  ])('records a visible error event for %s: %s', async (_n, outcome, recorded) => {
    const { controller, end } = setup();
    await controller.send(WB, chat(), { text: 'go' });
    end('c1', 1, outcome);
    await settle();
    const events = useWorkbenchStore.getState().chatEvents.c1.events.map((e) => e.event as { type: string; subtype?: string; text?: string });
    const found = events.find((e) => e.type === 'system' && e.subtype === 'error');
    if (recorded) expect(found?.text).toBe('claude: auth failed');
    else expect(found).toBeUndefined();
  });

  it('stops listening on teardown', () => {
    const { stop, emit } = setup();
    stop();
    emit('c1', 1, { type: 'assistant' } as AgentEventDraft);
    expect(seqs()).toEqual([]);
  });
});

describe('LocalTurnController backend queue', () => {
  const queued = (id: string, text: string) => ({ id, text, queuedAt: '2026-10-13T00:00:00Z' });
  const owned = { deviceId: () => 'dev1' };
  const stops: Array<() => void> = [];
  afterEach(() => stops.splice(0).forEach((stop) => stop()));
  const own = (extra: Parameters<typeof setup>[1] = owned) => {
    const made = setup([], extra);
    stops.push(made.stop);
    return made;
  };

  it('runs the first prompt the backend queued when the session was made', async () => {
    const { bridge, api } = own();
    useWorkbenchStore.getState().upsertChat(chat({ queuedMessages: [queued('m1', 'fix the login redirect')] }));
    await waitForCall(bridge.startTurn);

    expect(api.removeQueuedMessage).toHaveBeenCalledWith('c1', 'm1');
    expect(api.removeQueuedMessage.mock.invocationCallOrder[0]).toBeLessThan(bridge.startTurn.mock.invocationCallOrder[0]);
    expect(bridge.startTurn).toHaveBeenCalledTimes(1);
    expect(bridge.startTurn).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'c1', turn: 1, prompt: 'fix the login redirect' }));
    expect(userMessageText(useWorkbenchStore.getState().chatEvents.c1.events[0].event)).toBe('fix the login redirect');
  });

  it('runs a queue that was already loaded when the controller started', async () => {
    useWorkbenchStore.setState(initial, true);
    useWorkbenchStore.getState().upsertWorkbench(WB);
    useWorkbenchStore.getState().upsertChat(chat({ queuedMessages: [queued('m1', 'first')] }));
    const { bridge } = makeBridge();
    const api = makeApi();
    stops.push(new LocalTurnController({ bridge, api, loadHistory: async () => {}, ...owned, setTimer: () => 0, clearTimer: () => {} }).start());
    await waitForCall(bridge.startTurn);
    expect(bridge.startTurn).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'first' }));
  });

  it('runs the first message and queues the rest on this computer', async () => {
    const { bridge } = own();
    useWorkbenchStore.getState().upsertChat(chat({ queuedMessages: [queued('m1', 'one'), queued('m2', 'two')] }));
    await waitForCall(bridge.startTurn);
    await settle();
    expect(bridge.startTurn).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().localQueues.c1?.map((m) => m.text)).toEqual(['two']);
  });

  it.each([
    ['on another computer', { deviceId: () => 'dev2' }, {}],
    ['archived', owned, { archivedAt: '2026-10-14T00:00:00Z' }],
  ])('leaves the queue of a session %s alone', async (_name, extra, over) => {
    const { bridge, api } = own(extra);
    useWorkbenchStore.getState().upsertWorkbench({ ...WB, ...over });
    useWorkbenchStore.getState().upsertChat(chat({ queuedMessages: [queued('m1', 'go')] }));
    await settle();
    expect(api.removeQueuedMessage).not.toHaveBeenCalled();
    expect(bridge.startTurn).not.toHaveBeenCalled();
  });
});

describe('LocalTurnController startup reset', () => {
  const owned = { deviceId: () => 'dev1' };
  const history = [{ chatId: 'c1', seq: 1, turn: 3, event: { seq: 1, type: 'assistant' } }];

  function stale(live: string[] | Error = [], extra: Parameters<typeof setup>[1] = owned) {
    const made = setup(history, extra);
    (made.bridge as unknown as { runningTurns: jest.Mock }).runningTurns = jest.fn(async () => {
      if (live instanceof Error) throw live;
      return live;
    });
    useWorkbenchStore.getState().upsertChat(chat({ status: 'running' }));
    return made;
  }

  it('sets a chat left running by a quit app to idle, with a note in the transcript', async () => {
    const { controller, api } = stale();
    await controller.resetInterruptedTurns();

    const events = useWorkbenchStore.getState().chatEvents.c1.events;
    expect(events[events.length - 1]).toMatchObject({
      seq: 2,
      turn: 3,
      event: { type: 'system', subtype: 'local_turn_interrupted', text: 'The app quit during this turn.' },
    });
    expect(api.uploadLocalEvents).toHaveBeenCalledWith('c1', [expect.objectContaining({ seq: 2 })]);
    expect(api.updateLocalChat).toHaveBeenCalledWith('c1', { status: 'idle' });
    expect(useWorkbenchStore.getState().chats.wb1.find((c) => c.id === 'c1')?.status).toBe('idle');
  });

  it.each([
    ['its turn process still runs in main', ['c1'], owned],
    ['main cannot say which turns run', new Error('no answer'), owned],
    ['the session is on another computer', [], { deviceId: () => 'dev2' }],
  ])('leaves a running chat alone when %s', async (_name, live, extra) => {
    const { controller, api } = stale(live, extra);
    await controller.resetInterruptedTurns();
    expect(api.updateLocalChat).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().chatEvents.c1.events).toHaveLength(1);
    expect(useWorkbenchStore.getState().chats.wb1.find((c) => c.id === 'c1')?.status).toBe('running');
  });

  it('leaves a turn this app started alone', async () => {
    const { controller, api, bridge } = stale();
    await controller.send(WB, chat(), { text: 'go' });
    api.updateLocalChat.mockClear();
    await controller.resetInterruptedTurns();
    expect(api.updateLocalChat).not.toHaveBeenCalledWith('c1', { status: 'idle' });
    expect((bridge as unknown as { runningTurns: jest.Mock }).runningTurns).not.toHaveBeenCalled();
  });
});

async function waitForCall(fn: jest.Mock): Promise<void> {
  for (let i = 0; i < 50 && fn.mock.calls.length === 0; i++) await settle();
}

describe('LocalTurnController Create PR', () => {
  const CREATE_PR = { text: 'Create a pull request', intent: 'create_pr' as const };
  const REPLY =
    'Added the thing.\n\n```talyn-pr\n{"title":"feat: add the thing","body":"## Summary\\nAdds it.","commitMessage":"feat: wip","draft":false}\n```';
  const ok = (resultText = REPLY) => ({ sessionId: 's1', isError: false, resultText, cancelled: false });

  type Steps = Array<{ argv: string[] }>;
  const HEAD_SHA = 'a'.repeat(40);
  function gitWorld(
    bridge: ReturnType<typeof setup>['bridge'],
    over: { push?: { exitCode: number; stderr: string }; head?: string } = {}
  ) {
    bridge.exec.mockImplementation(async (_path: string, steps: Steps) => {
      const argv = steps.flatMap((s) => s.argv);
      if (argv.includes('--absolute-git-dir')) return { exitCode: 0, stdout: '/repo/.git\n', stderr: '' };
      if (argv.includes('--porcelain')) return { exitCode: 0, stdout: ' M a.ts\n', stderr: '' };
      if (argv.includes('rev-list')) return { exitCode: 0, stdout: '2\n', stderr: '' };
      if (argv.includes('push')) return { exitCode: 0, stdout: '', stderr: '', ...(over.push ?? {}) };
      if (argv.includes('--abbrev-ref')) return { exitCode: 0, stdout: over.head ?? `${HEAD_SHA}\nagent-branch\n`, stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    });
  }
  const gitArgvs = (bridge: ReturnType<typeof setup>['bridge']) =>
    bridge.exec.mock.calls.flatMap((c) => (c[1] as Steps).map((s) => s.argv));
  const prEvents = () =>
    useWorkbenchStore
      .getState()
      .chatEvents.c1.events.map((e) => e.event as { type: string })
      .filter((e) => e.type === 'talyn_pr');

  afterEach(() => jest.clearAllMocks());

  it('Claude: shows the short text, and hands the instructions over in the prompt and as a system prompt', async () => {
    const { controller, bridge } = setup();
    await controller.send({ ...WB, settings: { prompts: { create_pr: 'Mention the ticket.' } } }, chat(), CREATE_PR);
    const user = useWorkbenchStore.getState().chatEvents.c1.events[0];
    expect(userMessageText(user.event)).toBe('Create a pull request');
    expect(JSON.stringify(useWorkbenchStore.getState().chatEvents.c1.events)).not.toContain('Do not commit');
    const req = (bridge.startTurn.mock.calls[0] as unknown[])[0] as { prompt: string; appendSystemPrompt?: string };
    expect(req.prompt.startsWith(req.appendSystemPrompt ?? '')).toBe(true);
    expect(req.prompt.endsWith('---\n\nCreate a pull request')).toBe(true);
    expect(req.prompt).toContain(`Stay on branch \`${WB.branch}\``);
    expect(req.appendSystemPrompt).toContain('Do not commit, push or open the pull request');
    expect(req.appendSystemPrompt).toContain("override the repository's own pull-request instructions");
    expect(req.appendSystemPrompt).toContain('merged into `main`');
    expect(req.appendSystemPrompt).toContain('Mention the ticket.');
  });

  it('Codex: the instructions go in front of the prompt, and the transcript keeps the short text', async () => {
    const { controller, bridge } = setup();
    await controller.send(WB, chat({ agent: 'codex' }), CREATE_PR);
    const req = (bridge.startTurn.mock.calls[0] as unknown[])[0] as { prompt: string; appendSystemPrompt?: string };
    expect(req.appendSystemPrompt).toBeUndefined();
    expect(req.prompt).toContain('Do not commit, push or open the pull request');
    expect(req.prompt.endsWith('Create a pull request')).toBe(true);
    expect(userMessageText(useWorkbenchStore.getState().chatEvents.c1.events[0].event)).toBe('Create a pull request');
  });

  it('an ordinary message gets the standing PR instruction', async () => {
    const { controller, bridge } = setup();
    await controller.send(WB, chat(), { text: 'go' });
    expect(bridge.startTurn).toHaveBeenCalledWith(expect.objectContaining({ appendSystemPrompt: expect.stringContaining('```talyn-pr') }));
  });

  it('opens a PR after a successful ordinary turn', async () => {
    const { controller, bridge, api } = setup();
    gitWorld(bridge);
    await controller.send(WB, chat(), { text: 'go' });
    await controller.handleTurnEnd('c1', ok());
    expect(api.createPullRequest).toHaveBeenCalledTimes(1);
    expect(prEvents()).toEqual([expect.objectContaining({ ok: true, number: 12 })]);
  });

  it.each(['off', 'linked', 'invalid', 'cancelled', 'error', 'awaiting_input'] as const)('skips an ordinary PR when %s', async (reason) => {
    const { controller, bridge, api } = setup();
    gitWorld(bridge);
    const wb = reason === 'off' ? { ...WB, settings: { autoCreatePr: false } } :
      reason === 'linked' ? { ...WB, pullRequestId: 'pr-1' } : WB;
    useWorkbenchStore.getState().upsertWorkbench(wb);
    await controller.send(wb, chat(), { text: 'go' });
    if (reason === 'awaiting_input') useWorkbenchStore.getState().upsertChat(chat({ status: 'awaiting_input' }));
    await controller.handleTurnEnd('c1', {
      ...ok(reason === 'invalid' ? 'Done.\n```talyn-pr\n{broken}\n```' : REPLY),
      cancelled: reason === 'cancelled', isError: reason === 'error',
    });
    expect(api.createPullRequest).not.toHaveBeenCalled();
    expect(prEvents()).toEqual([]);
  });

  it('at the end of the turn commits, pushes and asks the backend to open the PR, then says so in the thread', async () => {
    const { controller, bridge, api } = setup();
    gitWorld(bridge);
    await controller.send(WB, chat(), CREATE_PR);
    await controller.handleTurnEnd('c1', ok());

    expect(gitArgvs(bridge)).toContainEqual(['git', 'commit', '--no-verify', '-m', 'feat: wip']);
    expect(gitArgvs(bridge)).toContainEqual(['git', 'push', '--no-verify', '-u', 'origin', 'HEAD']);
    expect(api.createPullRequest).toHaveBeenCalledWith('wb1', {
      title: 'feat: add the thing',
      body: '## Summary\nAdds it.',
      commitMessage: 'feat: wip',
      draft: false,
      base: 'main',
      pushed: true,
    });
    expect(prEvents()).toEqual([
      expect.objectContaining({ type: 'talyn_pr', ok: true, number: 12, url: 'https://github.com/acme/app/pull/12', existing: false }),
    ]);
    expect(useWorkbenchStore.getState().workbenches.wb1.pullRequestId).toBe('pr-12');
    expect(api.uploadLocalEvents.mock.calls.flatMap((c) => c[1]).some((e: WorkbenchEvent) => e.event.type === 'talyn_pr')).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();
    expect(api.updateLocalChat).toHaveBeenLastCalledWith('c1', expect.objectContaining({ status: 'idle' }));
  });

  it('runs a queued Create PR with its intent', async () => {
    const { controller, bridge } = setup();
    await controller.send(WB, chat(), { text: 'first' });
    expect((await controller.send(WB, chat({ status: 'running' }), CREATE_PR)).queued).toBe(true);
    await controller.handleTurnEnd('c1', ok('done'));
    expect(bridge.startTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        prompt: expect.stringMatching(/```talyn-pr[\s\S]*Create a pull request$/),
        appendSystemPrompt: expect.stringContaining('```talyn-pr'),
      })
    );
  });

  it('records the missing block in the thread and opens nothing', async () => {
    const { controller, bridge, api } = setup();
    gitWorld(bridge);
    await controller.send(WB, chat(), CREATE_PR);
    await controller.handleTurnEnd('c1', ok('I could not work out what changed.'));
    expect(prEvents()).toEqual([
      expect.objectContaining({ ok: false, message: 'The agent did not return a pull request title. Press Create PR to try again.' }),
    ]);
    expect(gitArgvs(bridge).some((a) => a.includes('push'))).toBe(false);
    expect(api.createPullRequest).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      'Could not open the pull request',
      'The agent did not return a pull request title. Press Create PR to try again.',
      expect.objectContaining({ label: 'Open session' })
    );
    // It asked the backend for a PR the agent opened itself, by the worktree's HEAD.
    expect(api.adoptPullRequest).toHaveBeenCalledWith('wb1', { sha: HEAD_SHA, branch: 'agent-branch' });
  });

  it('links the PR the agent opened itself, and says so instead of the missing-block error', async () => {
    const { controller, bridge, api } = setup();
    gitWorld(bridge);
    api.adoptPullRequest.mockResolvedValueOnce({
      workbench: { ...WB, branch: 'agent-branch', pullRequestId: 'pr-77' },
      pullRequest: { number: 77, url: 'https://github.com/acme/app/pull/77', headRef: 'agent-branch' },
    });
    await controller.send(WB, chat(), CREATE_PR);
    await controller.handleTurnEnd('c1', ok('Opened https://github.com/acme/app/pull/999.'));
    expect(prEvents()).toEqual([
      expect.objectContaining({ ok: true, adopted: true, existing: true, number: 77, url: 'https://github.com/acme/app/pull/77' }),
    ]);
    expect(useWorkbenchStore.getState().workbenches.wb1).toMatchObject({ branch: 'agent-branch', pullRequestId: 'pr-77' });
    expect(api.createPullRequest).not.toHaveBeenCalled();
    expect(gitArgvs(bridge).some((a) => a.includes('push'))).toBe(false);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ['the backend fails', { head: undefined, fail: true }],
    ['the worktree has no commit', { head: 'fatal: ambiguous argument HEAD\n', fail: false }],
  ])('keeps the missing-block error when %s', async (_name, over) => {
    const { controller, bridge, api } = setup();
    gitWorld(bridge, { head: over.head });
    if (over.fail) api.adoptPullRequest.mockRejectedValueOnce(new Error('offline'));
    await controller.send(WB, chat(), CREATE_PR);
    await controller.handleTurnEnd('c1', ok('No block here.'));
    expect(prEvents()).toEqual([
      expect.objectContaining({ ok: false, message: 'The agent did not return a pull request title. Press Create PR to try again.' }),
    ]);
    if (!over.fail) expect(api.adoptPullRequest).not.toHaveBeenCalled();
  });

  it('records a refused push in the thread and toasts it', async () => {
    const { controller, bridge, api } = setup();
    gitWorld(bridge, { push: { exitCode: 128, stderr: 'remote: Permission to acme/app.git denied to tom.' } });
    await controller.send(WB, chat(), CREATE_PR);
    await controller.handleTurnEnd('c1', ok());
    const [outcome] = prEvents() as unknown as Array<{ ok: boolean; message: string }>;
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toMatch(/^GitHub refused the push\. Check that your git credentials can write to acme\/app\./);
    expect(api.createPullRequest).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      'Could not open the pull request',
      outcome.message,
      expect.objectContaining({ label: 'Open session' })
    );
  });

  describe('a failure the agent can fix', () => {
    const REJECTED = { exitCode: 1, stderr: ' ! [rejected]        HEAD -> lisbon (fetch first)' };
    const startCalls = (bridge: ReturnType<typeof setup>['bridge']) =>
      bridge.startTurn.mock.calls.map((c) => (c as unknown[])[0] as { prompt: string; appendSystemPrompt?: string; turn: number });
    const userEvents = () =>
      useWorkbenchStore.getState().chatEvents.c1.events
        .map((e) => e.event as { type: string; talyn?: { origin?: string; trigger?: { kind: string; attempt: number; error: string } } })
        .filter((e) => e.type === 'user');

    it('starts a retry turn that gives the agent the error', async () => {
      const { controller, bridge } = setup();
      gitWorld(bridge, { push: REJECTED });
      await controller.send(WB, chat(), CREATE_PR);
      await controller.handleTurnEnd('c1', ok());

      const calls = startCalls(bridge);
      expect(calls).toHaveLength(2);
      expect(calls[1].turn).toBe(2);
      expect(calls[1].appendSystemPrompt).toContain('`git merge origin/lisbon`');
      expect(calls[1].appendSystemPrompt).toContain('(fetch first)');
      expect(calls[1].appendSystemPrompt).not.toContain('Do not commit, push or open the pull request');
      const retry = userEvents()[1];
      expect(retry.talyn).toEqual({
        kind: 'user_message',
        origin: 'talyn',
        trigger: { kind: 'pr_retry', attempt: 1, error: expect.stringMatching(/^GitHub rejected the push/) },
      });
    });

    it('stops after two retries', async () => {
      const { controller, bridge } = setup();
      gitWorld(bridge, { push: REJECTED });
      await controller.send(WB, chat(), CREATE_PR);
      await controller.handleTurnEnd('c1', ok());
      await controller.handleTurnEnd('c1', ok());
      await controller.handleTurnEnd('c1', ok());
      expect(startCalls(bridge)).toHaveLength(3);
      expect(userEvents().map((e) => e.talyn?.trigger?.attempt ?? null)).toEqual([null, 1, 2]);
      expect(prEvents()).toHaveLength(3);
    });

    it('runs the message the person queued instead of a retry', async () => {
      const { controller, bridge } = setup();
      gitWorld(bridge, { push: REJECTED });
      await controller.send(WB, chat(), CREATE_PR);
      expect((await controller.send(WB, chat({ status: 'running' }), { text: 'leave it' })).queued).toBe(true);
      await controller.handleTurnEnd('c1', ok());
      expect(startCalls(bridge)).toHaveLength(2);
      expect(startCalls(bridge)[1].prompt).toBe('leave it');
    });

    it('does not retry a refused push', async () => {
      const { controller, bridge } = setup();
      gitWorld(bridge, { push: { exitCode: 128, stderr: 'remote: Permission to acme/app.git denied to tom.' } });
      await controller.send(WB, chat(), CREATE_PR);
      await controller.handleTurnEnd('c1', ok());
      expect(startCalls(bridge)).toHaveLength(1);
    });
  });

  it.each([
    ['a failed turn', { isError: true, cancelled: false }],
    ['a cancelled turn', { isError: false, cancelled: true }],
  ])('opens nothing after %s', async (_n, over) => {
    const { controller, bridge, api } = setup();
    gitWorld(bridge);
    await controller.send(WB, chat(), CREATE_PR);
    await controller.handleTurnEnd('c1', { ...ok(), ...over });
    expect(prEvents()).toEqual([]);
    expect(api.createPullRequest).not.toHaveBeenCalled();
  });

  it('opens one PR when the end of the turn is reported twice', async () => {
    const { controller, bridge, api } = setup();
    gitWorld(bridge);
    await controller.send(WB, chat(), CREATE_PR);
    await Promise.all([controller.handleTurnEnd('c1', ok()), controller.handleTurnEnd('c1', ok())]);
    expect(api.createPullRequest).toHaveBeenCalledTimes(1);
    expect(prEvents()).toHaveLength(1);
  });

  it('keeps the chat busy while the PR is opened, so a message sent meanwhile queues', async () => {
    const { controller, bridge, api } = setup();
    gitWorld(bridge);
    let release: () => void = () => {};
    api.createPullRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              workbench: { ...WB, pullRequestId: 'pr-12' },
              pullRequest: { number: 12, url: 'u' },
              existing: false,
            });
        })
    );
    await controller.send(WB, chat(), CREATE_PR);
    const ending = controller.handleTurnEnd('c1', ok());
    await new Promise((r) => setTimeout(r, 0));
    expect(controller.isRunning('c1')).toBe(true);
    expect((await controller.send(WB, chat(), { text: 'next' })).queued).toBe(true);
    release();
    await ending;
    expect(bridge.startTurn).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: 'next' }));
  });
});

describe('LocalTurnController session titles', () => {
  function withTitle(answer: string | null | Error) {
    const ctx = setup();
    const generateTitle = jest.fn(async (_input: { agent: string; message: string }) => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const update = jest.fn(async (id: string, patch: { generatedTitle?: string }) => ({
      ...WB,
      id,
      title: patch.generatedTitle ?? null,
    }));
    Object.assign(ctx.bridge, { generateTitle });
    Object.assign(ctx.api, { update });
    return { ...ctx, generateTitle, update };
  }

  it('asks for a title on the first turn and shows it, keeping the name and branch', async () => {
    const { controller, generateTitle, update } = withTitle('Explain Merge Queue');
    await controller.send(WB, chat(), { text: 'explain how the merge queue works' });
    await settle();
    expect(generateTitle).toHaveBeenCalledWith({ agent: 'claude', message: 'explain how the merge queue works' });
    expect(update).toHaveBeenCalledWith('wb1', { generatedTitle: 'Explain Merge Queue' });
    expect(useWorkbenchStore.getState().workbenches.wb1).toMatchObject({
      title: 'Explain Merge Queue',
      name: 'lisbon',
      branch: 'lisbon',
    });
  });

  it('does not ask after the first turn', async () => {
    const { controller, generateTitle } = withTitle('Explain Merge Queue');
    useWorkbenchStore.getState().appendEvents('c1', [{ chatId: 'c1', seq: 1, turn: 1, event: { seq: 1, type: 'user' } as never }]);
    await controller.send(WB, chat(), { text: 'next' });
    await settle();
    expect(generateTitle).not.toHaveBeenCalled();
  });

  it.each([
    ['no title', null],
    ['a failed call', new Error('spawn failed')],
  ])('keeps the name, and still runs the turn, on %s', async (_label, answer) => {
    const { controller, bridge, update } = withTitle(answer);
    await controller.send(WB, chat(), { text: 'explain it' });
    await settle();
    expect(bridge.startTurn).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().workbenches.wb1.title).toBeUndefined();
  });

  it('never asks for a session that already has a title', async () => {
    const { controller, generateTitle } = withTitle('Explain Merge Queue');
    await controller.send({ ...WB, title: 'My own name' }, chat(), { text: 'explain it' });
    await settle();
    expect(generateTitle).not.toHaveBeenCalled();
  });

  it('does not send a title when a person set one while the call ran', async () => {
    const { controller, generateTitle, update } = withTitle('Explain Merge Queue');
    let release!: (v: string) => void;
    generateTitle.mockImplementationOnce(() => new Promise((r) => (release = r)));
    const pending = controller.generateTitle(WB, 'claude', 'explain it');
    useWorkbenchStore.getState().upsertWorkbench({ ...WB, title: 'My own name' });
    release('Explain Merge Queue');
    await pending;
    expect(update).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().workbenches.wb1.title).toBe('My own name');
  });

  it('asks once per session', async () => {
    const { controller, generateTitle } = withTitle(null);
    await controller.generateTitle(WB, 'claude', 'one');
    await controller.generateTitle(WB, 'claude', 'two');
    expect(generateTitle).toHaveBeenCalledTimes(1);
  });

  it('does nothing with an older main process that has no title call', async () => {
    const { controller, bridge, api } = setup();
    await controller.send(WB, chat(), { text: 'explain it' });
    await settle();
    expect(bridge.startTurn).toHaveBeenCalledTimes(1);
    expect('update' in api).toBe(false);
  });
});

describe('LocalTurnController branch naming', () => {
  const REPLY =
    'Added the thing.\n\n```talyn-pr\n{"title":"feat: add the thing","body":"Adds it.","commitMessage":"feat: wip","draft":false}\n```';
  const done = (resultText: string) => ({ sessionId: 's1', isError: false, resultText, cancelled: false });
  const NEW = 'tom/add-thing';
  type Steps = Array<{ argv: string[] }>;
  type Decision =
    | { outcome: 'rename'; from: string; to: string }
    | { outcome: 'suggest' }
    | { outcome: 'keep'; reason: string }
    | { outcome: 'not_now'; reason: string };

  const flushAll = async () => {
    for (let i = 0; i < 20; i++) await settle();
  };

  function withNaming(over: {
    reserve?: (input: { chatId?: string; title?: string; suggestion?: string }) => Promise<Decision>;
    rename?: (input: { path: string; from: string; to: string }) => Promise<{ ok: true } | { ok: false; reason: string }>;
    confirm?: () => Promise<{ outcome: 'renamed'; workbench: Workbench } | { outcome: 'refused'; reason: 'name_taken' | 'row_changed' }>;
    head?: string;
    deadlineMs?: number;
  } = {}) {
    const ctx = setup();
    const order: string[] = [];
    ctx.bridge.exec.mockImplementation(async (_path: string, steps: Steps) => {
      const argv = steps.flatMap((s) => s.argv);
      if (argv.includes('--absolute-git-dir')) return { exitCode: 0, stdout: '/repo/.git\n', stderr: '' };
      if (argv.includes('--porcelain')) return { exitCode: 0, stdout: ' M a.ts\n', stderr: '' };
      if (argv.includes('rev-list')) return { exitCode: 0, stdout: '2\n', stderr: '' };
      if (argv.includes('push')) {
        order.push('push');
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (argv.includes('merge-base')) return { exitCode: 0, stdout: 'b'.repeat(40), stderr: '' };
      if (argv.includes('--name-only')) return { exitCode: 0, stdout: 'src/thing.ts\0', stderr: '' };
      if (argv.includes('--others')) return { exitCode: 0, stdout: 'src/new.ts\0', stderr: '' };
      if (argv.join(' ') === 'git rev-parse --abbrev-ref HEAD') return { exitCode: 0, stdout: `${over.head ?? 'lisbon'}\n`, stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const nameBranch = jest.fn(async (_id: string, input: { chatId?: string; title?: string; suggestion?: string }) => {
      order.push(input.title !== undefined || input.suggestion !== undefined ? 'reserve' : 'check');
      if (over.reserve) return over.reserve(input);
      if (input.title === undefined && input.suggestion === undefined) return { outcome: 'suggest' } as Decision;
      return { outcome: 'rename', from: 'lisbon', to: NEW } as Decision;
    });
    const confirmBranchName = jest.fn(async (_id: string, _input: { from: string; to: string }) => {
      order.push('confirm');
      return over.confirm ? over.confirm() : { outcome: 'renamed' as const, workbench: { ...WB, branch: NEW } };
    });
    const update = jest.fn(async (id: string, patch: { branch?: string }) => ({ ...WB, id, ...patch }));
    const renameBranch = jest.fn(async (input: { path: string; from: string; to: string }) => {
      order.push(`rename ${input.from} ${input.to}`);
      return over.rename ? over.rename(input) : ({ ok: true } as const);
    });
    const suggestBranchName = jest.fn(async (_input: { agent: string; message: string; changedFiles: string[]; finalMessage: string }) =>
      'add-thing'
    );
    // Like the backend: the PR answer carries the row as it is when the PR opens.
    ctx.api.createPullRequest.mockImplementation(async (id: string) => ({
      workbench: { ...useWorkbenchStore.getState().workbenches[id], pullRequestId: 'pr-12' },
      pullRequest: { number: 12, url: 'https://github.com/acme/app/pull/12' },
      existing: false,
    }));
    Object.assign(ctx.bridge, { renameBranch, suggestBranchName });
    Object.assign(ctx.api, { nameBranch, confirmBranchName, update });
    Object.assign((ctx.controller as unknown as { deps: object }).deps, { branchNamingDeadlineMs: over.deadlineMs ?? 60_000 });
    return { ...ctx, order, nameBranch, confirmBranchName, renameBranch, suggestBranchName, update };
  }

  afterEach(() => jest.clearAllMocks());

  describe('a turn that opens a PR', () => {
    it('renames the branch from the PR title before the push, and the row follows', async () => {
      const { controller, order, nameBranch, suggestBranchName } = withNaming();
      await controller.send(WB, chat(), { text: 'add the thing' });
      await controller.handleTurnEnd('c1', done(REPLY));
      expect(nameBranch).toHaveBeenCalledWith('wb1', { chatId: 'c1', title: 'feat: add the thing' });
      expect(suggestBranchName).not.toHaveBeenCalled();
      expect(order).toEqual(['reserve', `rename lisbon ${NEW}`, 'confirm', 'push']);
      expect(useWorkbenchStore.getState().workbenches.wb1.branch).toBe(NEW);
    });

    it('renames the branch back when Talyn refuses the confirm, then pushes the old name', async () => {
      const { controller, order } = withNaming({ confirm: async () => ({ outcome: 'refused', reason: 'name_taken' }) });
      await controller.send(WB, chat(), { text: 'add the thing' });
      await controller.handleTurnEnd('c1', done(REPLY));
      expect(order).toEqual(['reserve', `rename lisbon ${NEW}`, 'confirm', `rename ${NEW} lisbon`, 'push']);
      expect(useWorkbenchStore.getState().workbenches.wb1.branch).toBe('lisbon');
    });

    it('sends a lost confirm again before it gives up', async () => {
      const confirm = jest
        .fn<Promise<{ outcome: 'renamed'; workbench: Workbench }>, []>()
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce({ outcome: 'renamed', workbench: { ...WB, branch: NEW } });
      const { controller, order } = withNaming({ confirm });
      await controller.send(WB, chat(), { text: 'add the thing' });
      await controller.handleTurnEnd('c1', done(REPLY));
      expect(order).toEqual(['reserve', `rename lisbon ${NEW}`, 'confirm', 'confirm', 'push']);
      expect(useWorkbenchStore.getState().workbenches.wb1.branch).toBe(NEW);
    });

    it.each([
      ['main refuses the rename', { rename: async () => ({ ok: false as const, reason: 'has_upstream' }) }, ['reserve', `rename lisbon ${NEW}`, 'push']],
      ['Talyn keeps the name', { reserve: async () => ({ outcome: 'keep' as const, reason: 'on_github' }) }, ['reserve', 'push']],
      ['Talyn cannot be reached', { reserve: async () => Promise.reject(new Error('offline')) }, ['reserve', 'push']],
    ])('keeps the name and still pushes when %s', async (_name, over, expected) => {
      const { controller, order, confirmBranchName, api } = withNaming(over as Parameters<typeof withNaming>[0]);
      await controller.send(WB, chat(), { text: 'add the thing' });
      await controller.handleTurnEnd('c1', done(REPLY));
      expect(order).toEqual(expected);
      expect(confirmBranchName).not.toHaveBeenCalled();
      expect(api.createPullRequest).toHaveBeenCalledTimes(1);
      expect(useWorkbenchStore.getState().workbenches.wb1.branch).toBe('lisbon');
    });

    it('pushes the old name when Talyn does not answer in time, and never renames later', async () => {
      let answer: (d: Decision) => void = () => {};
      const { controller, order, renameBranch } = withNaming({
        deadlineMs: 20,
        reserve: () => new Promise<Decision>((resolve) => (answer = resolve)),
      });
      await controller.send(WB, chat(), { text: 'add the thing' });
      await controller.handleTurnEnd('c1', done(REPLY));
      expect(order).toEqual(['reserve', 'push']);
      answer({ outcome: 'rename', from: 'lisbon', to: NEW });
      await flushAll();
      expect(renameBranch).not.toHaveBeenCalled();
    });

    it('does nothing with an older main process that cannot rename', async () => {
      const { controller, bridge, order, nameBranch } = withNaming();
      delete (bridge as Partial<typeof bridge> & { renameBranch?: unknown }).renameBranch;
      await controller.send(WB, chat(), { text: 'add the thing' });
      await controller.handleTurnEnd('c1', done(REPLY));
      expect(nameBranch).not.toHaveBeenCalled();
      expect(order).toEqual(['push']);
    });
  });

  describe('a first turn that opens no PR', () => {
    it('asks the local model, after a check, then renames and confirms', async () => {
      const { controller, order, nameBranch, suggestBranchName } = withNaming();
      await controller.send(WB, chat(), { text: 'add the thing' });
      await controller.handleTurnEnd('c1', done('Added the thing.'));
      await flushAll();
      expect(suggestBranchName).toHaveBeenCalledWith({
        agent: 'claude',
        message: 'add the thing',
        changedFiles: ['src/thing.ts', 'src/new.ts'],
        finalMessage: 'Added the thing.',
      });
      expect(nameBranch.mock.calls.map((c) => c[1])).toEqual([{ chatId: 'c1' }, { chatId: 'c1', suggestion: 'add-thing' }]);
      expect(order).toEqual(['check', 'reserve', `rename lisbon ${NEW}`, 'confirm']);
      expect(useWorkbenchStore.getState().workbenches.wb1.branch).toBe(NEW);
    });

    it('does not ask the model when Talyn says the branch keeps its name', async () => {
      const { controller, order, suggestBranchName } = withNaming({ reserve: async () => ({ outcome: 'keep', reason: 'chosen_branch' }) });
      await controller.send(WB, chat(), { text: 'add the thing' });
      await controller.handleTurnEnd('c1', done('Added the thing.'));
      await flushAll();
      expect(suggestBranchName).not.toHaveBeenCalled();
      expect(order).toEqual(['check']);
    });

    it.each([
      ['a later turn', async (c: LocalTurnController) => {
        useWorkbenchStore.getState().appendEvents('c1', [{ chatId: 'c1', seq: 1, turn: 1, event: { seq: 1, type: 'user' } as never }]);
        await c.send(WB, chat(), { text: 'more' });
      }],
      ['a failed turn', async (c: LocalTurnController) => c.send(WB, chat(), { text: 'add the thing' })],
      ['a queued message waiting', async (c: LocalTurnController) => {
        await c.send(WB, chat(), { text: 'add the thing' });
        await c.send(WB, chat({ status: 'running' }), { text: 'and then this' });
      }],
      ['a session with a PR', async (c: LocalTurnController) => {
        const linked = { ...WB, pullRequestId: 'pr-1' };
        useWorkbenchStore.getState().upsertWorkbench(linked);
        await c.send(linked, chat(), { text: 'add the thing' });
      }],
    ])('does nothing after %s', async (name, start) => {
      const { controller, nameBranch, renameBranch } = withNaming();
      await start(controller);
      await controller.handleTurnEnd('c1', { ...done('Added the thing.'), isError: name === 'a failed turn' });
      await flushAll();
      expect(nameBranch).not.toHaveBeenCalled();
      expect(renameBranch).not.toHaveBeenCalled();
    });
  });

  describe('a rename_branch turn', () => {
    it('reports the branch the agent left checked out', async () => {
      const { controller, update } = withNaming({ head: 'feat/add-thing' });
      await controller.send(WB, chat(), { text: 'rename it', intent: 'rename_branch' });
      await controller.handleTurnEnd('c1', done('feat/add-thing'));
      await flushAll();
      expect(update).toHaveBeenCalledWith('wb1', { branch: 'feat/add-thing' });
      expect(useWorkbenchStore.getState().workbenches.wb1.branch).toBe('feat/add-thing');
    });

    it.each([['an unchanged branch', 'lisbon'], ['a detached HEAD', 'HEAD']])('reports nothing for %s', async (_name, head) => {
      const { controller, update } = withNaming({ head });
      await controller.send(WB, chat(), { text: 'rename it', intent: 'rename_branch' });
      await controller.handleTurnEnd('c1', done('lisbon'));
      await flushAll();
      expect(update).not.toHaveBeenCalled();
    });
  });
});

describe('stopLocalWorkbench', () => {
  it('drops the queued messages first, so a cancelled turn starts nothing, then stops the session', async () => {
    const { controller, bridge, end } = setup();
    await controller.send(WB, chat(), { text: 'go' });
    await controller.send(WB, chat(), { text: 'queued' });
    useWorkbenchStore.getState().upsertChat(chat({ id: 'other', workbenchId: 'wb2' }));
    useWorkbenchStore.getState().enqueueLocal('other', { id: 'q', text: 'keep', queuedAt: '2026-10-13T00:00:00Z' });
    expect(useWorkbenchStore.getState().localQueues.c1).toHaveLength(1);

    const stopWorkbench = jest.fn(async () => {
      end('c1', 1, { cancelled: true, isError: true });
    });
    await stopLocalWorkbench('wb1', { stopWorkbench });
    await settle();

    expect(stopWorkbench).toHaveBeenCalledWith('wb1');
    expect(useWorkbenchStore.getState().localQueues.c1).toBeUndefined();
    expect(useWorkbenchStore.getState().localQueues.other).toHaveLength(1);
    expect(bridge.startTurn).toHaveBeenCalledTimes(1);
  });
});

describe('createLocalWorkbench', () => {
  afterEach(() => {
    delete (window as unknown as { electron?: unknown }).electron;
    jest.restoreAllMocks();
  });

  it.each([
    ['a branch it names from the prompt', {}, 'tom/fix-login-redirect', true],
    ['a branch a person chose', { branch: 'my-branch' }, 'my-branch', false],
    ['a pull request branch', { branch: 'their-branch', fromPullRequestId: 'pr-1' }, 'their-branch', false],
  ])('tells Talyn whether it is %s', async (_name, over, branch, generated) => {
    const createWorktree = jest.fn(async () => ({ path: '/work/x' }));
    (window as unknown as { electron: unknown }).electron = { workbench: { createWorktree, exec: jest.fn() } };
    const create = jest.spyOn(realApi.workbenches, 'create').mockResolvedValue(WB);
    await createLocalWorkbench({
      workspaceId: 'ws1', repositoryId: 'r1', repoFullName: 'acme/app', agent: 'claude', baseBranch: 'main',
      takenNames: [], branchPrefix: 'tom/', prompt: 'fix the login redirect', ...over,
    });
    expect(createWorktree).toHaveBeenCalledWith(expect.objectContaining({ branch, newBranch: generated }));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ branch, branchGenerated: generated }));
  });

  it('records the branch main used when the wished name was taken', async () => {
    const createWorktree = jest.fn(async () => ({ path: '/work/x', branch: 'tom/fix-login-redirect-2' }));
    (window as unknown as { electron: unknown }).electron = { workbench: { createWorktree, exec: jest.fn() } };
    const create = jest.spyOn(realApi.workbenches, 'create').mockResolvedValue(WB);
    await createLocalWorkbench({
      workspaceId: 'ws1', repositoryId: 'r1', repoFullName: 'acme/app', agent: 'claude', baseBranch: 'main',
      takenNames: [], branchPrefix: 'tom/', prompt: 'fix the login redirect',
    });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ branch: 'tom/fix-login-redirect-2', branchGenerated: true }));
  });
});
