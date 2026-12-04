import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { eq } from 'drizzle-orm';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { createTestDb, seedUser } from './helpers/testDb.js';
import { claudeTurnLines, FakeFleet, isAgentTurn, isTitleScript, isWorkSaveScript, type ExecReply } from './helpers/fakeFleet.js';
import { storeChangesCopy, type StoredCopy } from './helpers/storedChanges.js';
import {
  fleetAccounts,
  pullRequests,
  repositories,
  workbenchBackgroundJobs,
  workbenchChats,
  workbenchScriptRuns,
  workbenchWakeups,
  workspaces,
} from '../db/schema.js';
import { resolveWorkbenchConfig } from '@talyn/shared';
import { userFacingError } from '../services/workbenches/errors.js';

/**
 * The workbench routes, end to end against a fake fleet: the gate, tenancy,
 * provisioning, the turn queue, the transcript, cancel, archive and the
 * local-runtime split.
 */

const emitted: Array<{ workspaceId: string; type: string; payload: unknown }> = [];

vi.mock('../services/websocket.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/websocket.js')>()),
  broadcastToWorkspace: (workspaceId: string, event: { type: string; payload: unknown }) => {
    emitted.push({ workspaceId, type: event.type, payload: event.payload });
  },
}));

vi.mock('../services/workbenches/move.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/workbenches/move.js')>();
  return { ...actual, startStaleGoldenMove: vi.fn(actual.startStaleGoldenMove) };
});

let creds: { claudeToken?: string; openaiKey?: string } | null = { claudeToken: 'sk-ant-oat-claude', openaiKey: 'oa-codex' };
let reauth: string[] = [];
let fleetRegistered = true;

vi.mock('../services/selfHosted/credentials.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/selfHosted/credentials.js')>()),
  getSelfHostedCredentials: async () => creds,
  fleetAgentStatus: async () => ({
    connectedAgents: [...(creds?.claudeToken ? ['claude'] : []), ...(creds?.openaiKey ? ['codex'] : [])],
    reauthAgents: reauth,
  }),
}));

vi.mock('../services/cloudProviders/registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/cloudProviders/registry.js')>()),
  getCloudProvider: () => (fleetRegistered ? { type: 'selfhosted' } : null),
}));

vi.mock('../services/repoDefaultBranch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/repoDefaultBranch.js')>()),
  reconcileDefaultBranch: async (input: { stored: string }) => input.stored || 'main',
}));

const { settleArchivesForTests, sweepStrandedProvisions } = await import('../services/workbenches/lifecycle.js');
const { memoryWorkObjectStore, setWorkObjectStoreForTests } = await import('../services/workbenches/workStorage.js');
const { workbenchRoutes } = await import('../routes/workbenches.js');
const { apiErrorHandler } = await import('../routes/index.js');
const { wrapAsyncRoutes } = await import('../middleware/asyncHandler.js');
const { githubService } = await import('../services/github.js');
const { refreshDiffStat } = await import('../services/workbenches/changes.js');
const { changesSnapshotKey, resetChangesSnapshotsForTests } = await import('../services/workbenches/changesSnapshot.js');
const { resetFeatureFlagsForTests } = await import('../services/featureFlags.js');
const { sandboxIdFor, setWorkbenchFleetClientForTests } = await import('../services/workbenches/sandboxRuntime.js');
const { resetSandboxStatusCacheForTests } = await import('../services/workbenches/sandboxStatus.js');
const { resetChangesStoreForTests } = await import('../services/workbenches/changesStore.js');
const { resetChangesStoredForTests } = await import('../services/workbenches/changesStored.js');
const { resetChangesGithubForTests } = await import('../services/workbenches/changesGithub.js');
const { GitHubRateLimitError } = await import('../services/githubRateGate.js');
const { claimOrEnqueue, finishTurn, getChat, getWorkbench, insertChat, insertWorkbench, listChats, updateChat, updateWorkbench, rowToWorkbench } = await import('../services/workbenches/store.js');
const { liveWorkbenchForPr } = await import('../services/workbenches/prSessions.js');
const { startStaleGoldenMove } = await import('../services/workbenches/move.js');
const { backfillMergeArchives } = await import('../services/workbenches/mergeBackfill.js');
const recovery = await import('../services/workbenches/recovery.js');
const idleArchive = await import('../services/workbenches/idleArchive.js');
const { ORPHAN_MESSAGE, sweepOrphanedTurns, turnMarker } = await import('../services/workbenches/turns.js');
const { resolveRunCredentials } = await import('../services/selfHosted/runCredentials.js');
const { FleetNotDeployedError } = await import('../services/selfHosted/credentials.js');
const { FleetCapacityError, FleetHttpError } = await import('../services/selfHosted/client.js');
const { buildSandboxCreateBody } = await import('../services/selfHosted/sandboxRun.js');

/** A response body read loosely: these tests assert on shapes the routes define, field by field. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

interface Json {
  status: number;
  body: { success: boolean; data?: Loose; error?: string; code?: string };
}

describe('workbench routes', () => {
  let testDb: Awaited<ReturnType<typeof createTestDb>>;
  let server: Server;
  let base: string;
  let fleet: FakeFleet;

  async function call(method: string, path: string, body?: unknown, user = 'owner-a'): Promise<Json> {
    const resp = await fetch(`${base}${path}`, {
      method,
      headers: { 'x-user': user, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: resp.status, body: (await resp.json()) as Json['body'] };
  }

  /** A fleet whose box has a repository with no config and an agent that answers `text`. */
  function scriptedFleet(turn: (script: string) => ExecReply | Promise<ExecReply> | null = () => null): void {
    fleet.handler = async (script) => {
      const custom = await turn(script);
      if (custom) return custom;
      if (isAgentTurn(script) || isAgentTurn(script, 'codex')) {
        return { stdout: claudeTurnLines('sess-1', 'done') };
      }
      if (script.includes('git commit-tree')) return { stdout: `${'c'.repeat(40)}\n` };
      return { exitCode: 0, stdout: '' };
    };
  }

  async function createSandboxWorkbench(extra: Record<string, unknown> = {}): Promise<Loose> {
    const res = await call('POST', '/workbenches', {
      workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'sandbox', agent: 'claude', ...extra,
    });
    expect(res.status).toBe(200);
    await vi.waitFor(async () => expect((await getWorkbench(res.body.data.id))?.status).toBe('ready'), { timeout: 5000 });
    return res.body.data;
  }

  async function createLocalWorkbench(): Promise<Loose> {
    const res = await call('POST', '/workbenches', {
      workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'local', agent: 'claude', deviceId: 'dev-1', localPath: '/tmp/wt',
    });
    expect(res.status).toBe(200);
    return res.body.data;
  }

  const chatIdOf = async (workbenchId: string) => (await listChats(workbenchId))[0].id;
  const idle = (chatId: string) =>
    vi.waitFor(async () => expect((await getChat(chatId))?.status).not.toBe('running'), { timeout: 5000 });

  beforeEach(async () => {
    emitted.length = 0;
    creds = { claudeToken: 'sk-ant-oat-claude', openaiKey: 'oa-codex' };
    reauth = [];
    fleetRegistered = true;
    vi.stubEnv('WORKBENCHES_ENABLED', 'true');
    // A deployed fleet, by the registry path. Readiness reads only these.
    vi.stubEnv('FLEET_API_TOKEN', 'fleet-token');
    vi.stubEnv('FLEET_PINNED_ENDPOINT', '');
    vi.stubEnv('FLEET_GATEWAY_TOKEN', '');
    vi.stubEnv('FLEET_ALLOWED', 'true');
    resetFeatureFlagsForTests();
    testDb = await createTestDb();
    await seedUser(testDb.db, { id: 'owner-a' });
    await seedUser(testDb.db, { id: 'owner-b' });
    await testDb.db.insert(workspaces).values([
      { id: 'ws-a', ownerId: 'owner-a', name: 'A' },
      { id: 'ws-b', ownerId: 'owner-b', name: 'B' },
    ]);
    await testDb.db.insert(repositories).values([
      { id: 'repo-a', workspaceId: 'ws-a', name: 'acme/app', url: 'https://github.com/acme/app', defaultBranch: 'main' },
      { id: 'repo-b', workspaceId: 'ws-b', name: 'other/app', url: 'https://github.com/other/app', defaultBranch: 'main' },
    ]);
    vi.spyOn(githubService, 'branchExists').mockResolvedValue(false);
    vi.spyOn(githubService, 'getVerifiedAccessToken').mockResolvedValue('gh-token');
    fleet = new FakeFleet();
    scriptedFleet();
    setWorkbenchFleetClientForTests(async () => fleet.asClient());

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const id = req.headers['x-user'] as string;
      req.user = { id, email: `${id}@example.test`, isAdmin: false };
      next();
    });
    app.use('/workbenches', wrapAsyncRoutes(workbenchRoutes()));
    app.use(apiErrorHandler);
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await settleArchivesForTests();
    setWorkObjectStoreForTests(null);
    setWorkbenchFleetClientForTests(null);
    await new Promise((resolve) => server.close(resolve));
    await testDb.cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetFeatureFlagsForTests();
  });

  it('lets only the owner cancel an automatic resume', async () => {
    const wb = await createSandboxWorkbench();
    const chatId = await chatIdOf(wb.id);
    await updateChat(chatId, { status: 'error', resumeAt: new Date(Date.now() + 60_000), resumeReason: 'Usage limit reached' });
    expect((await call('POST', `/workbenches/chats/${chatId}/resume/cancel`, {}, 'owner-b')).status).toBe(404);
    expect((await getChat(chatId))?.resumeAt).not.toBeNull();
    expect((await call('POST', `/workbenches/chats/${chatId}/resume/cancel`, {})).status).toBe(200);
    expect((await getChat(chatId))?.resumeAt).toBeNull();
  });

  describe('the gate', () => {
    it.each([
      ['GET', '/workbenches?workspaceId=ws-a'],
      ['POST', '/workbenches'],
    ])('refuses %s %s with 403 when the flag is off', async (method, path) => {
      vi.stubEnv('WORKBENCHES_ENABLED', 'false');
      resetFeatureFlagsForTests();
      const res = await call(method, path, method === 'POST' ? { workspaceId: 'ws-a' } : undefined);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('workbenches_unavailable');
    });

    it('refuses every route on an existing workbench when the flag is turned off afterwards', async () => {
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      vi.stubEnv('WORKBENCHES_ENABLED', 'false');
      resetFeatureFlagsForTests();
      for (const [method, path] of [
        ['GET', `/workbenches/${wb.id}`],
        ['GET', `/workbenches/${wb.id}/changes`],
        ['POST', `/workbenches/chats/${chatId}/messages`],
        ['GET', `/workbenches/chats/${chatId}/events`],
        ['POST', `/workbenches/${wb.id}/archive`],
        ['DELETE', `/workbenches/${wb.id}`],
      ]) {
        expect((await call(method, path, method === 'POST' ? { text: 'x' } : undefined)).status, `${method} ${path}`).toBe(403);
      }
    });

    it('requires a workspaceId to list', async () => {
      expect((await call('GET', '/workbenches')).status).toBe(400);
    });
  });

  describe('tenancy', () => {
    it("answers 404 for another owner's workspace, workbench and chat", async () => {
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      const asB = (method: string, path: string, body?: unknown) => call(method, path, body, 'owner-b');
      for (const [method, path, body] of [
        ['GET', '/workbenches?workspaceId=ws-a', undefined],
        ['GET', `/workbenches/${wb.id}`, undefined],
        ['PATCH', `/workbenches/${wb.id}`, { name: 'mine-now' }],
        ['DELETE', `/workbenches/${wb.id}`, undefined],
        ['POST', `/workbenches/${wb.id}/archive`, undefined],
        ['POST', `/workbenches/${wb.id}/chats`, {}],
        ['GET', `/workbenches/${wb.id}/file?path=a`, undefined],
        ['POST', `/workbenches/${wb.id}/scripts/run`, undefined],
        ['POST', `/workbenches/${wb.id}/actions/fix_checks`, undefined],
        ['POST', `/workbenches/${wb.id}/pull-request`, { title: 't', base: 'main' }],
        ['GET', `/workbenches/${wb.id}/ports/3000/x`, undefined],
        ['POST', `/workbenches/chats/${chatId}/messages`, { text: 'hi' }],
        ['POST', `/workbenches/chats/${chatId}/cancel`, undefined],
        ['GET', `/workbenches/chats/${chatId}/events`, undefined],
        ['GET', `/workbenches/chats/${chatId}/checkpoints`, undefined],
        ['DELETE', `/workbenches/chats/${chatId}`, undefined],
        ['POST', `/workbenches/chats/${chatId}/local-events`, { events: [] }],
        ['PATCH', `/workbenches/chats/${chatId}/local`, { status: 'idle' }],
      ] as const) {
        expect((await asB(method, path, body)).status, `${method} ${path}`).toBe(404);
      }
      expect(await getWorkbench(wb.id)).not.toBeNull();
    });

    it("refuses a repository or a pull request from another workspace", async () => {
      const repo = await call('POST', '/workbenches', {
        workspaceId: 'ws-a', repositoryId: 'repo-b', runtime: 'sandbox', agent: 'claude',
      });
      expect(repo.status).toBe(400);
      await testDb.db.insert(pullRequests).values({
        id: 'pr-b', workspaceId: 'ws-b', repositoryId: 'repo-b', owner: 'other', repo: 'app', number: 1, state: 'open',
        lastSummary: { headBranch: 'feature' },
      });
      const pr = await call('POST', '/workbenches', {
        workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'sandbox', agent: 'claude', fromPullRequestId: 'pr-b',
      });
      expect(pr.status).toBe(400);
      expect(fleet.created).toEqual([]);
    });
  });

  describe('creating', () => {
    /** The provision keeps the box's start times on the row too; these tests are about the other keys. */
    const withoutBoxStart = (settings: object | undefined) => {
      const { boxStart: _boxStart, boxStarts: _boxStarts, sandboxAgents: _sandboxAgents, ...rest } = (settings ?? {}) as Record<string, unknown>;
      return rest;
    };

    it('records the fleet sandbox id and keeps other settings', async () => {
      const createSandbox = fleet.createSandbox.bind(fleet);
      fleet.createSandbox = async (input) => {
        const created = await createSandbox(input);
        return { ...created, sandbox: { ...created.sandbox, id: `${input.id}--3542ee` } };
      };
      const wb = await createSandboxWorkbench({ internetAccess: false });
      expect(withoutBoxStart((await getWorkbench(wb.id))?.settings)).toEqual({
        internetAccess: false,
        fleetSandboxId: `${sandboxIdFor(wb.id)}--3542ee`,
        boxSize: 'standard',
      });
    });

    it('answers at once as provisioning, then clones and becomes ready', async () => {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      scriptedFleet(async (script) => {
        if (script.includes('git clone')) await held;
        return null;
      });
      const res = await call('POST', '/workbenches', {
        workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'sandbox', agent: 'claude',
      });
      expect(res.body.data).toMatchObject({
        status: 'provisioning', sandboxState: 'creating', runtime: 'sandbox', repoFullName: 'acme/app',
        baseBranch: 'main', sandboxId: `${sandboxIdFor(res.body.data.id)}`, error: null,
      });
      expect(res.body.data.branch).toBe(res.body.data.name);
      expect(res.body.data.chats).toHaveLength(1);
      release();
      await vi.waitFor(async () => expect((await getWorkbench(res.body.data.id))?.status).toBe('ready'));
      const row = await getWorkbench(res.body.data.id);
      expect(row).toMatchObject({ sandboxState: 'running', fleetHost: 'host-1', statusMessage: null });
      const clone = fleet.scripts.find((s) => s.includes('git clone'))!;
      expect(clone).toContain('https://github.com/acme/app.git /work/app');
      const statuses = emitted.filter((e) => e.type === 'workbench:updated').map((e) => (e.payload as Loose).workbench.status);
      expect(statuses[0]).toBe('provisioning');
      expect(statuses[statuses.length - 1]).toBe('ready');
    });

    it.each([
      ['a session', {}],
      ['a thread', { kind: 'thread', repositoryId: undefined }],
    ])('names %s from namingText when the first message goes separately', async (_label, extra) => {
      const res = await call('POST', '/workbenches', {
        workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'sandbox', agent: 'claude',
        namingText: 'Fix the login redirect loop', ...extra,
      });
      expect(res.status).toBe(200);
      expect(res.body.data.name).toBe('fix-login-redirect');
      if (!('kind' in extra)) expect(res.body.data.branch).toBe('fix-login-redirect-loop');
      expect(res.body.data.chats[0]).toMatchObject({ title: 'Fix the login redirect loop', queuedMessages: [] });
    });

    it.each([
      ['claude', 'anthropic'],
      ['codex', 'openai'],
    ] as const)(
      'creates a bare %s box with both vendor keys',
      async (agent, provider) => {
        const wb = await createSandboxWorkbench({ agent });
        const body = fleet.created[0];
        expect(body).toMatchObject({ id: `${sandboxIdFor(wb.id)}`, workspaceId: 'ws-a', provider, githubToken: 'gh-token', anthropicKey: 'sk-ant-oat-claude', openaiKey: 'oa-codex' });
        expect(body.policy).toEqual({
          credentials: { google: 'none' },
          egress: { mode: 'open' },
          github: { readAllRepos: true },
        });
        // Bare and long-lived: no task, and no `ephemeral` to stop it after one.
        expect(body).not.toHaveProperty('task');
        expect(body).not.toHaveProperty('ephemeral');
        // With no task to carry task.repo, the box names its repository at the
        // top level. Without it the fleet proxy refuses the commit, checks and
        // review-thread endpoints that Create PR and Fix checks need.
        expect(body.repo).toBe('acme/app');
      },
    );

    it("names the repository's DEFAULT branch for the golden, never the session's base", async () => {
      await testDb.db.update(repositories).set({ defaultBranch: 'trunk' }).where(eq(repositories.id, 'repo-a'));
      const wb = await createSandboxWorkbench({ baseBranch: 'release/2' });
      expect((await getWorkbench(wb.id))?.baseBranch).toBe('release/2');
      const body = fleet.created[0];
      expect(body.repo).toBe('acme/app');
      expect(body.baseBranch).toBe('trunk');
      expect(body).not.toHaveProperty('task');
    });

    it.each([
      ['a bare box with a repo', { repo: 'acme/app' }, 'trunk'],
      ['a bare box with no repo', {}, undefined],
      ['a task dispatch', { repo: 'acme/app', task: { taskType: 'code_writing', prompt: 'x', repo: { slug: 'acme/app', baseBranch: 'trunk' } } }, undefined],
    ] as const)('sends a top-level baseBranch only for %s', async (_name, extra, expected) => {
      const built = await buildSandboxCreateBody({
        id: 'sb-1', workspaceId: 'ws-a', provider: 'anthropic', model: 'Claude',
        creds: { claudeToken: 'sk-ant-oat-claude' }, githubToken: 'gh', mcpServerIds: null,
        baseBranch: 'trunk', ...extra,
      });
      if (!built.ok) throw new Error(built.error);
      expect(built.body.baseBranch).toBe(expected);
    });

    it.each([
      [undefined, true],
      [true, true],
      [false, false],
    ] as const)('stores internetAccess %s and creates the box with access %s', async (flag, open) => {
      const wb = await createSandboxWorkbench(flag === undefined ? {} : { internetAccess: flag });
      expect(withoutBoxStart((await getWorkbench(wb.id))?.settings)).toEqual(
        flag === undefined ? { boxSize: 'standard' } : { internetAccess: flag, boxSize: 'standard' },
      );
      expect(fleet.created[0].policy?.egress).toEqual(open ? { mode: 'open' } : undefined);
    });

    it.each(['false', 1, null, {}])('rejects a non-boolean internetAccess value: %s', async (internetAccess) => {
      const res = await call('POST', '/workbenches', {
        workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'sandbox', agent: 'claude', internetAccess,
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('internetAccess must be a boolean');
      expect(fleet.created).toEqual([]);
    });

    it.each([
      ['claude', { openaiKey: 'oa-codex' }],
      ['codex', { claudeToken: 'sk-ant-oat-claude' }],
    ] as const)('refuses a %s workbench when that subscription is not connected', async (agent, held) => {
      creds = held;
      const res = await call('POST', '/workbenches', {
        workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'sandbox', agent,
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('agent_not_connected');
      expect(fleet.created).toEqual([]);
    });

    it('fails visibly, with the reason, when the clone fails', async () => {
      scriptedFleet((script) => (script.includes('git clone') ? { exitCode: 128, stderr: 'fatal: repository not found' } : null));
      const res = await call('POST', '/workbenches', {
        workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'sandbox', agent: 'claude',
      });
      await vi.waitFor(async () => expect((await getWorkbench(res.body.data.id))?.status).toBe('error'));
      const got = await call('GET', `/workbenches/${res.body.data.id}`);
      expect(got.body.data.error).toContain('repository not found');
    });

    it('puts the workspace branch prefix on a new branch, never on an explicit one', async () => {
      await testDb.db.update(workspaces).set({ settings: { sessionBranchPrefix: 'tom/' } }).where(eq(workspaces.id, 'ws-a'));
      const fresh = await createSandboxWorkbench();
      expect(fresh.branch).toBe(`tom/${fresh.name}`);
      const named = await createSandboxWorkbench({ branch: 'feat/thing' });
      expect(named.branch).toBe('feat/thing');
      expect(named.name).not.toContain('/');
    });

    it.each([
      ['weak words are dropped', 'look at the flaky login test', 'tom/flaky-login-test'],
      ['a pull request link leads', 'review https://github.com/acme/app/pull/42 for races', 'tom/pr-42-review-races'],
      ['no usable word falls back to the session name', 'can you please do this', null],
    ])('names a new branch from the prompt: %s', async (_label, prompt, expected) => {
      await testDb.db.update(workspaces).set({ settings: { sessionBranchPrefix: 'tom/' } }).where(eq(workspaces.id, 'ws-a'));
      const wb = await createSandboxWorkbench({ prompt });
      expect(wb.branch).toBe(expected ?? `tom/${wb.name}`);
    });

    it('keeps an explicit branch when there is a prompt', async () => {
      const wb = await createSandboxWorkbench({ prompt: 'look at the flaky login test', branch: 'feat/thing' });
      expect(wb.branch).toBe('feat/thing');
    });

    it('starts from a pull request on its head branch, linked', async () => {
      await testDb.db.insert(pullRequests).values({
        id: 'pr-a', workspaceId: 'ws-a', repositoryId: 'repo-a', owner: 'acme', repo: 'app', number: 42, state: 'open',
        lastSummary: { headBranch: 'feat/thing', baseBranch: 'develop', mergeable: 'MERGEABLE', ciStatus: 'failing_required' },
      });
      const wb = await createSandboxWorkbench({ fromPullRequestId: 'pr-a' });
      expect(wb).toMatchObject({ branch: 'feat/thing', baseBranch: 'develop', pullRequestId: 'pr-a' });
      const got = await call('GET', `/workbenches/${wb.id}`);
      expect(got.body.data.pr).toMatchObject({ number: 42, state: 'open', ciStatus: 'failure' });
    });

    describe('an existing branch with a session PR', () => {
      async function seedLinkedPr(overrides: Partial<typeof pullRequests.$inferInsert> = {}, linkedWorkspace = 'ws-a') {
        await testDb.db.insert(pullRequests).values({
          id: 'pr-a', workspaceId: 'ws-a', repositoryId: 'repo-a', owner: 'acme', repo: 'app', number: 42,
          state: 'open', lastSummary: { headBranch: 'feat/thing', baseBranch: 'develop', createdAt: '2026-01-01T00:00:00Z' },
          ...overrides,
        });
        await insertWorkbench({
          id: 'previous', workspaceId: linkedWorkspace, repositoryId: overrides.repositoryId ?? 'repo-a',
          repoFullName: 'acme/app', name: 'previous', branch: 'feat/thing', baseBranch: 'develop',
          runtime: 'local', agent: 'claude', status: 'archived', archivedAt: new Date(),
          pullRequestId: 'pr-a', pullRequestLinkExplicit: true,
        });
      }

      it.each([false, true])('links before the first push when the previous session is archived: %s', async (archived) => {
        await seedLinkedPr();
        if (!archived) await updateWorkbench('previous', { archivedAt: null, status: 'ready' });
        const wb = await createSandboxWorkbench({ branch: ' feat/thing ' });
        expect(wb).toMatchObject({ branch: 'feat/thing', baseBranch: 'develop', pullRequestId: 'pr-a' });
        expect(wb.pr).toMatchObject({ number: 42, state: 'open' });
        await backfillMergeArchives();
        expect(await getWorkbench(wb.id)).toMatchObject({ pullRequestId: 'pr-a', pullRequestLinkExplicit: true });
        expect(await liveWorkbenchForPr('ws-a', 'pr-a')).toMatchObject({ id: wb.id });
      });

      it('keeps the requested base branch', async () => {
        await seedLinkedPr();
        expect(await createSandboxWorkbench({ branch: 'feat/thing', baseBranch: 'master' }))
          .toMatchObject({ pullRequestId: 'pr-a', baseBranch: 'master' });
      });

      it('uses the repository default when the PR has no base branch', async () => {
        await seedLinkedPr({ lastSummary: { headBranch: 'feat/thing', createdAt: '2026-01-01T00:00:00Z' } });
        expect(await createSandboxWorkbench({ branch: 'feat/thing' }))
          .toMatchObject({ pullRequestId: 'pr-a', baseBranch: 'main' });
      });

      it.each(['closed', 'merged', 'unlinked', 'other-workspace', 'other-repository', 'foreign-session', 'other-branch'])(
        'does not reuse a %s PR link', async (reason) => {
          await testDb.db.insert(repositories).values({
            id: 'repo-other', workspaceId: 'ws-a', name: 'acme/other', url: 'https://github.com/acme/other',
          });
          await seedLinkedPr({
            ...(reason === 'closed' || reason === 'merged' ? { state: reason } : {}),
            ...(reason === 'other-workspace' ? { workspaceId: 'ws-b', repositoryId: 'repo-b' } : {}),
            ...(reason === 'other-repository' ? { repositoryId: 'repo-other' } : {}),
          }, reason === 'foreign-session' || reason === 'other-workspace' ? 'ws-b' : 'ws-a');
          if (reason === 'unlinked') await updateWorkbench('previous', { pullRequestId: null });
          const wb = await createSandboxWorkbench({ branch: reason === 'other-branch' ? 'feat/other' : 'feat/thing' });
          expect(wb).toMatchObject({ pullRequestId: null, baseBranch: 'main' });
        },
      );

      it.each([false, true])('links a local branch only when the branch is not generated: %s', async (branchGenerated) => {
        await seedLinkedPr();
        const res = await call('POST', '/workbenches', {
          workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'local', agent: 'claude',
          deviceId: 'dev-1', localPath: '/tmp/wt', branch: 'feat/thing', branchGenerated,
        });
        expect(res.status).toBe(200);
        expect(res.body.data.pullRequestId).toBe(branchGenerated ? null : 'pr-a');
      });

      it('uses an explicit PR selection before a branch match', async () => {
        await seedLinkedPr();
        await testDb.db.insert(pullRequests).values({
          id: 'pr-selected', workspaceId: 'ws-a', repositoryId: 'repo-a', owner: 'acme', repo: 'app', number: 43,
          state: 'open', lastSummary: { headBranch: 'feat/selected', baseBranch: 'release' },
        });
        expect(await createSandboxWorkbench({ branch: 'feat/thing', fromPullRequestId: 'pr-selected' }))
          .toMatchObject({ branch: 'feat/selected', baseBranch: 'release', pullRequestId: 'pr-selected' });
      });
    });

    it('keeps the link to an older pull request through the merge backfill', async () => {
      await testDb.db.insert(pullRequests).values({
        id: 'pr-a', workspaceId: 'ws-a', repositoryId: 'repo-a', owner: 'acme', repo: 'app', number: 42, state: 'open',
        lastSummary: { headBranch: 'feat/thing', baseBranch: 'develop', headSha: 'abc', createdAt: '2026-01-01T00:00:00Z' },
      });
      const wb = await createSandboxWorkbench({ fromPullRequestId: 'pr-a' });
      await backfillMergeArchives();
      expect(await getWorkbench(wb.id)).toMatchObject({ pullRequestId: 'pr-a', pullRequestLinkExplicit: true });
    });

    it.each([
      [{ runtime: 'cloud' }, /runtime/],
      [{ agent: 'gemini' }, /agent/],
      [{ branch: 'bad..name' }, /branch/],
      [{ baseBranch: '-x' }, /baseBranch/],
      [{ name: 'Not Valid' }, /name/],
      [{ runtime: 'local' }, /deviceId/],
      [{ repositoryId: 'nope' }, /repository/],
    ])('refuses %j', async (override, message) => {
      const res = await call('POST', '/workbenches', {
        workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'sandbox', agent: 'claude', ...override,
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(message);
    });

    it('adds a suffix when a live workbench already has the requested name', async () => {
      await createSandboxWorkbench({ name: 'oslo' });
      expect((await createSandboxWorkbench({ name: 'oslo' })).name).toBe('oslo-2');
      expect((await createSandboxWorkbench({ name: 'oslo' })).name).toBe('oslo-3');
    });

    it('runs the first prompt once the box is ready', async () => {
      const wb = await createSandboxWorkbench({ prompt: 'add a readme' });
      const chatId = await chatIdOf(wb.id);
      await vi.waitFor(async () => expect((await getChat(chatId))?.turnCount).toBe(1));
      await idle(chatId);
      const events = await call('GET', `/workbenches/chats/${chatId}/events`);
      const turnEvents = events.body.data.events.filter((e: Loose) => e.event.subtype !== 'boot_metric');
      expect(turnEvents[0].event).toMatchObject({
        type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'add a readme' }] },
      });
    });
  });

  describe('a turn', () => {
    it.each(['claude', 'codex'] as const)('resolves a repo image for %s', async (agent) => {
      const wb = await createSandboxWorkbench({ agent });
      const chatId = await chatIdOf(wb.id);
      const attachment = { name: 'shot.png', mimeType: 'image/png', path: '.context/attachments/shot.png' };
      expect((await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'Review this', attachments: [attachment] })).status).toBe(200);
      await idle(chatId);
      const turn = fleet.execs.find((entry) => isAgentTurn(entry.script, agent))!;
      if (agent === 'codex') expect(turn.script).toContain('-i /work/app/.context/attachments/shot.png');
      else expect(turn.script).toContain('/work/app/.context/attachments/shot.png (image/png)');
    });

    it.each([1, 2, 50])('stores the stream in order with %i event(s) per frame, ignoring other commands', async (frameSize) => {
      fleet.frameSize = frameSize;
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      const sent = await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'hello' });
      expect(sent.body.data).toEqual({ queued: false });
      await idle(chatId);

      const page = await call('GET', `/workbenches/chats/${chatId}/events`);
      // The box's boot metric lands before the turn's own events.
      const events = page.body.data.events.filter((e: Loose) => e.event.subtype !== 'boot_metric');
      expect(events.map((e: Loose) => e.event.type)).toEqual(['user', 'system', 'assistant', 'result']);
      expect(events.map((e: Loose) => e.seq)).toEqual([2, 3, 4, 5]);
      expect(events.every((e: Loose) => e.turn === 1 && e.event.seq === e.seq)).toBe(true);
      // The other command's line carried a different nonce and never got in.
      expect(JSON.stringify(events)).not.toContain('foreign');
      expect(page.body.data.cursor).toBe(5);

      const chat = await getChat(chatId);
      expect(chat).toMatchObject({ status: 'idle', agentSessionId: 'sess-1', turnCount: 1 });
      const live = emitted.filter((e) => e.type === 'workbench:event').flatMap((e) => (e.payload as Loose).events);
      expect(live.map((e: Loose) => e.seq)).toEqual([2, 3, 4, 5]);
    });

    it('copies switched-on instruction files in before the CLI, and a failed copy does not fail the turn', async () => {
      const { putInstructionFile } = await import('../services/workbenches/instructions.js');
      await putInstructionFile('ws-a', {
        key: 'claude-user', agent: 'claude', target: 'user', sourcePath: '~/.claude/CLAUDE.md', content: 'be terse', enabled: true,
      });
      scriptedFleet((script) => (script.includes('.claude/rules') && script.includes('TALYN_F0') ? { exitCode: 1, stderr: 'disk full' } : null));
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'hi' });
      await idle(chatId);
      const sync = fleet.execs.findIndex((e) => e.script.includes('.claude/rules') && e.script.includes('TALYN_F0'));
      const turn = fleet.execs.findIndex((e) => isAgentTurn(e.script));
      expect(sync).toBeGreaterThan(-1);
      expect(sync).toBeLessThan(turn);
      expect(fleet.execs[sync].req.env?.TALYN_F0).toBe(Buffer.from('be terse').toString('base64'));
      expect(await getChat(chatId)).toMatchObject({ status: 'idle', statusMessage: null });
    });

    it('runs no instruction sync for a workspace that never stored a file', async () => {
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'hi' });
      await idle(chatId);
      // The Talyn briefing (rules/talyn.md, the talyn:briefing block) rides the skill pack. The instruction sync writes neither of these.
      expect(fleet.execs.some((e) => e.req.env?.TALYN_F0 !== undefined && e.script.includes('talyn:instructions'))).toBe(false);
    });

    it('runs claude as a sandbox turn: fresh credentials, then the CLI (no checkpoint on a fresh box)', async () => {
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: "- fix 'it'", planMode: true, model: 'claude-opus-5', effort: 'high' });
      await idle(chatId);
      const turn = fleet.execs.find((e) => isAgentTurn(e.script))!;
      expect(turn.follow).toBe(false);
      expect(turn.script).toContain('--permission-mode plan');
      expect(turn.script).toContain('--model claude-opus-5');
      expect(turn.script).toContain('--effort high');
      expect(turn.script).not.toContain('--resume');
      expect(turn.script.endsWith(`-- '- fix '\\''it'\\'''`)).toBe(true);
      expect(turn.req.cwd).toBe('/work/app');
      expect(turn.req.env).toMatchObject({ IS_SANDBOX: '1', CLAUDE_CODE_MAX_RETRIES: '5', TALYN_WORKBENCH_NAME: wb.name, CONDUCTOR_PORT: '3000' });
      expect(turn.req.env?.TALYN_PID_FILE).toContain(turnMarker(chatId));
      // The credential push includes both vendors before the agent runs.
      const order = fleet.scripts.map((s) => (s.includes('git commit-tree') ? 'checkpoint' : isAgentTurn(s) ? 'agent' : ''));
      // A fresh box skips the turn-start checkpoint, so none runs before the agent.
      expect(order.slice(0, order.indexOf('agent'))).not.toContain('checkpoint');
      expect(fleet.credentialPushes[0].creds).toEqual({ githubToken: 'gh-token', anthropicKey: 'sk-ant-oat-claude', openaiKey: 'oa-codex', repo: 'acme/app', policy: { credentials: { google: 'none' } } });
      const cps = await call('GET', `/workbenches/chats/${chatId}/checkpoints`);
      expect(cps.body.data).toEqual([]);

      // The second turn resumes the session the first one reported.
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'again' });
      await vi.waitFor(async () => expect((await getChat(chatId))?.turnCount).toBe(2));
      await idle(chatId);
      const second = fleet.execs.filter((e) => isAgentTurn(e.script))[1];
      expect(second.script).toContain('--resume sess-1');
      expect(second.script).toContain('--permission-mode bypassPermissions');
      // No effort on the message or the chat runs at High.
      expect(second.script).toContain('--effort high');
    });

    it('queues messages sent while a turn runs and drains them in order', async () => {
      const releases: Array<() => void> = [];
      const prompts: string[] = [];
      scriptedFleet((script) => {
        if (!isAgentTurn(script)) return null;
        prompts.push(script.slice(script.lastIndexOf('-- ') + 3));
        return { stdout: claudeTurnLines('sess-1', 'ok'), hold: new Promise<void>((r) => releases.push(r)) };
      });
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      const post = (text: string) => call('POST', `/workbenches/chats/${chatId}/messages`, { text });

      expect((await post('one')).body.data).toEqual({ queued: false });
      await vi.waitFor(() => expect(releases).toHaveLength(1));
      expect((await post('two')).body.data).toEqual({ queued: true });
      expect((await post('three')).body.data).toEqual({ queued: true });
      expect((await getChat(chatId))?.queuedMessages.map((m) => m.text)).toEqual(['two', 'three']);

      releases[0]();
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      expect((await getChat(chatId))?.queuedMessages.map((m) => m.text)).toEqual(['three']);
      releases[1]();
      await vi.waitFor(() => expect(releases).toHaveLength(3));
      releases[2]();
      await idle(chatId);

      expect(prompts).toEqual(['one', 'two', 'three']);
      const page = await call('GET', `/workbenches/chats/${chatId}/events`);
      const users = page.body.data.events.filter((e: Loose) => e.event.type === 'user');
      expect(users.map((e: Loose) => [e.turn, e.event.message.content[0].text])).toEqual([[1, 'one'], [2, 'two'], [3, 'three']]);
      expect((await getChat(chatId))).toMatchObject({ status: 'idle', turnCount: 3, queuedMessages: [] });
    });

    it('removes a queued message before it runs', async () => {
      let release!: () => void;
      scriptedFleet((script) =>
        isAgentTurn(script)
          ? { stdout: claudeTurnLines('s', 'ok'), hold: new Promise<void>((r) => (release = r)) }
          : null,
      );
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'one' });
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'two' });
      const queued = (await getChat(chatId))!.queuedMessages[0];
      const removed = await call('DELETE', `/workbenches/chats/${chatId}/queue/${queued.id}`);
      expect(removed.body.data.queuedMessages).toEqual([]);
      release();
      await idle(chatId);
      expect((await getChat(chatId))?.turnCount).toBe(1);
    });

    it('marks the chat as an error, with the reason in the transcript, when the agent fails', async () => {
      scriptedFleet((script) =>
        isAgentTurn(script) ? { stdout: [], stderr: 'Error: invalid API key', exitCode: 1 } : null,
      );
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'go' });
      await idle(chatId);
      expect(await getChat(chatId)).toMatchObject({ status: 'error', statusMessage: 'Error: invalid API key' });
      const page = await call('GET', `/workbenches/chats/${chatId}/events`);
      expect(page.body.data.events.at(-1).event).toMatchObject({ type: 'result', is_error: true, result: 'Error: invalid API key' });
    });

    it('refuses the turn, without running the agent, when the subscription has gone', async () => {
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      creds = { openaiKey: 'oa-codex' };
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'go' });
      await idle(chatId);
      expect((await getChat(chatId))?.status).toBe('error');
      expect((await getChat(chatId))?.statusMessage).toMatch(/no Claude account/);
      expect(fleet.scripts.some((s) => isAgentTurn(s))).toBe(false);
      // Never a push with the key left out, which the gateway would fill from its own custody.
      expect(fleet.credentialPushes).toEqual([]);
    });

    it.each([
      [{ text: '' }, 400],
      [{ text: '   ' }, 400],
      [{}, 400],
      [{ text: 'x', effort: 'extreme' }, 400],
      [{ text: 'x', attachments: [{ name: 'a' }] }, 400],
    ])('refuses the message %j', async (body, status) => {
      const wb = await createSandboxWorkbench();
      const res = await call('POST', `/workbenches/chats/${await chatIdOf(wb.id)}/messages`, body);
      expect(res.status).toBe(status);
    });
  });

  describe('cancel', () => {
    it('stops the agent by its marker, keeps its session, and starts the queued message', async () => {
      let kill!: () => void;
      const agentScripts: string[] = [];
      scriptedFleet((script) => {
        if (isAgentTurn(script)) {
          agentScripts.push(script);
          // The queued message runs to the end.
          if (agentScripts.length > 1) return null;
          // The agent answered before the cancel, so its session is kept for the next turn.
          return { stdout: claudeTurnLines('sess-9', 'x').slice(0, 2), hold: new Promise<void>((_r, reject) => (kill = () => reject(new Error('killed')))) };
        }
        return null;
      });
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'long job' });
      await vi.waitFor(() => expect(agentScripts).toHaveLength(1));
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'later' });

      fleet.handler = ((prev) => async (script, req) => {
        if (script.includes('send INT')) {
          expect(req.env?.TALYN_MARKER).toBe(turnMarker(chatId));
          kill();
          return { exitCode: 0 };
        }
        return prev(script, req);
      })(fleet.handler);
      const res = await call('POST', `/workbenches/chats/${chatId}/cancel`);
      expect(res.status).toBe(200);
      // A person pressed Stop, so the message queued behind the turn starts, in the same session.
      await vi.waitFor(() => expect(agentScripts).toHaveLength(2));
      expect(agentScripts[1]).toContain('sess-9');
      await idle(chatId);

      const chat = await getChat(chatId);
      expect(chat).toMatchObject({ status: 'idle', turnCount: 2 });
      expect(chat?.queuedMessages).toEqual([]);
      const page = await call('GET', `/workbenches/chats/${chatId}/events`);
      const firstTurn = (page.body.data.events as Loose[]).filter((e) => e.turn === 1);
      expect(firstTurn.at(-1).event).toMatchObject({ type: 'result', subtype: 'cancelled' });
    });

    it('is a no-op on an idle chat', async () => {
      const wb = await createSandboxWorkbench();
      const before = fleet.scripts.length;
      expect((await call('POST', `/workbenches/chats/${await chatIdOf(wb.id)}/cancel`)).status).toBe(200);
      expect(fleet.scripts.length).toBe(before);
    });

    it('settles a turn a dead process left running, and says why', async () => {
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      await updateChat(chatId, { status: 'running', turnCount: 1,
        turnOwner: 'previous-instance', turnHeartbeatAt: new Date(Date.now() - 91_000) });
      const before = fleet.scripts.length;
      expect(await sweepOrphanedTurns()).toBe(1);
      await vi.waitFor(async () => expect(await getChat(chatId)).toMatchObject({ status: 'error', statusMessage: ORPHAN_MESSAGE }));
      expect(fleet.scripts.slice(before).some((script) => script.includes('pkill'))).toBe(false);
      const page = await call('GET', `/workbenches/chats/${chatId}/events`);
      expect(page.body.data.events.at(-1).event.result).toBe(ORPHAN_MESSAGE);
      expect(await sweepOrphanedTurns()).toBe(0);
    });
  });

  describe('agent switching', () => {
    it('continues an idle Claude conversation with Codex through a recap', async () => {
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'Remember pineapple.' });
      await idle(chatId);
      await updateChat(chatId, { model: 'claude-opus-5-5' });

      const switched = await call('PATCH', `/workbenches/chats/${chatId}`, { agent: 'codex', model: null });
      expect(switched.status).toBe(200);
      expect(switched.body.data).toMatchObject({ agent: 'codex', model: 'gpt-6.2-sol', agentSessionId: null });
      expect(await getChat(chatId)).toMatchObject({ agent: 'codex', model: 'gpt-6.2-sol', agentSessionId: null });
      expect((await testDb.db.select({ pending: workbenchChats.recapPending })
        .from(workbenchChats).where(eq(workbenchChats.id, chatId)))[0].pending).toBe(true);

      scriptedFleet((script) => isAgentTurn(script, 'codex') ? {
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: 'codex-session' }),
          JSON.stringify({ type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'Pineapple.' } }),
          JSON.stringify({ type: 'turn.completed', usage: {} }),
        ],
      } : null);
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'What should you remember?' });
      await idle(chatId);

      const turn = fleet.execs.findLast((entry) => isAgentTurn(entry.script, 'codex'))!;
      expect(turn.script).toContain('User: Remember pineapple.');
      expect(turn.script).toContain('Assistant: done');
      expect(await getChat(chatId)).toMatchObject({
        agent: 'codex', agentSessionId: 'codex-session', turnCount: 2,
      });
      expect((await testDb.db.select({ pending: workbenchChats.recapPending })
        .from(workbenchChats).where(eq(workbenchChats.id, chatId)))[0].pending).toBe(false);
    });

    it('stops a running Claude turn before switching the chat to Codex', async () => {
      let kill!: () => void;
      let started = false;
      scriptedFleet((script) => {
        if (!isAgentTurn(script)) return null;
        started = true;
        return {
          stdout: [claudeTurnLines('claude-session', 'working')[0]],
          hold: new Promise<void>((_resolve, reject) => (kill = () => reject(new Error('killed')))),
        };
      });
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'Long task' });
      await vi.waitFor(() => expect(started).toBe(true));
      fleet.handler = ((previous) => async (script, req) => {
        if (script.includes('send INT')) {
          kill();
          return { exitCode: 0 };
        }
        return previous(script, req);
      })(fleet.handler);

      const switched = await call('PATCH', `/workbenches/chats/${chatId}`, { agent: 'codex', model: null });
      expect(switched.status).toBe(200);
      expect(await getChat(chatId)).toMatchObject({
        agent: 'codex', status: 'idle', statusMessage: null, agentSessionId: null,
      });
      expect((await testDb.db.select({ pending: workbenchChats.recapPending })
        .from(workbenchChats).where(eq(workbenchChats.id, chatId)))[0].pending).toBe(true);
      const page = await call('GET', `/workbenches/chats/${chatId}/events`);
      expect(page.body.data.events.at(-1).event).toMatchObject({
        type: 'system', subtype: 'agent_switched', talyn: { from: 'claude', to: 'codex' },
      });
    });

    it('refuses a provider that the sandbox did not receive', async () => {
      creds = { claudeToken: 'sk-ant-oat-claude' };
      const wb = await createSandboxWorkbench();
      const chatId = await chatIdOf(wb.id);
      const res = await call('PATCH', `/workbenches/chats/${chatId}`, { agent: 'codex', model: null });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('sandbox_wrong_agent');
      expect(await getChat(chatId)).toMatchObject({ agent: 'claude' });
    });
  });

  describe('chats', () => {
    it('adds, edits and closes a chat, and a closed one leaves the embedded list', async () => {
      const wb = await createSandboxWorkbench();
      const added = await call('POST', `/workbenches/${wb.id}/chats`, { title: 'Second', planMode: true, effort: 'low' });
      expect(added.body.data).toMatchObject({ title: 'Second', planMode: true, effort: 'low', agent: 'claude', status: 'idle' });
      const edited = await call('PATCH', `/workbenches/chats/${added.body.data.id}`, { title: 'Renamed', model: null, effort: null, planMode: false });
      expect(edited.body.data).toMatchObject({ title: 'Renamed', model: null, effort: null, planMode: false });
      expect((await call('GET', `/workbenches/${wb.id}`)).body.data.chats).toHaveLength(2);

      expect((await call('DELETE', `/workbenches/chats/${added.body.data.id}`)).status).toBe(200);
      const list = await call('GET', '/workbenches?workspaceId=ws-a');
      expect(list.body.data[0].chats.map((c: Loose) => c.title)).toEqual(['Chat']);
      expect((await call('POST', `/workbenches/chats/${added.body.data.id}/messages`, { text: 'x' })).body.code).toBe('chat_closed');
    });

    it.each([
      [{ title: '' }],
      [{ effort: 'nope' }],
      [{ planMode: 'yes' }],
      [{ model: 5 }],
    ])('refuses the chat patch %j', async (patch) => {
      const wb = await createSandboxWorkbench();
      expect((await call('PATCH', `/workbenches/chats/${await chatIdOf(wb.id)}`, patch)).status).toBe(400);
    });
  });

  describe('bulk archive', () => {
    it('archives every session in one request and answers the archived rows', async () => {
      const a = await createLocalWorkbench();
      const b = await createLocalWorkbench();
      const res = await call('POST', '/workbenches/archive', { ids: [a.id, b.id, a.id] });
      expect(res.status).toBe(200);
      expect(res.body.data.failed).toEqual([]);
      expect(res.body.data.archived.map((w: Loose) => w.id).sort()).toEqual([a.id, b.id].sort());
      expect(res.body.data.archived.every((w: Loose) => w.status === 'archived' && w.archivedAt)).toBe(true);
      expect((await getWorkbench(a.id))?.archivedAt).not.toBeNull();
      expect((await getWorkbench(b.id))?.archivedAt).not.toBeNull();
    });

    it('archives more sessions than run at once and answers them in the order asked', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 11; i++) ids.push((await createLocalWorkbench()).id);
      const asked = [...ids.slice(5), 'missing', ...ids.slice(0, 5)];
      const res = await call('POST', '/workbenches/archive', { ids: asked });
      expect(res.status).toBe(200);
      expect(res.body.data.archived.map((w: Loose) => w.id)).toEqual(asked.filter((id) => id !== 'missing'));
      expect(res.body.data.failed).toEqual([{ id: 'missing', error: 'Session not found' }]);
      for (const id of ids) expect((await getWorkbench(id))?.archivedAt).not.toBeNull();
    });

    it('reports unknown and foreign ids as not found and still archives the others', async () => {
      const mine = await createLocalWorkbench();
      const theirs = await createLocalWorkbench();
      const res = await call('POST', '/workbenches/archive', { ids: [mine.id, 'missing'] });
      expect(res.body.data.archived.map((w: Loose) => w.id)).toEqual([mine.id]);
      expect(res.body.data.failed).toEqual([{ id: 'missing', error: 'Session not found' }]);

      const asB = await call('POST', '/workbenches/archive', { ids: [theirs.id] }, 'owner-b');
      expect(asB.status).toBe(200);
      expect(asB.body.data).toEqual({ archived: [], failed: [{ id: theirs.id, error: 'Session not found' }] });
      expect((await getWorkbench(theirs.id))?.archivedAt).toBeNull();
    });

    const makeBusy: Record<string, (wbId: string, chatId: string) => Promise<unknown>> = {
      'a running turn': (_wbId, chatId) => testDb.db.update(workbenchChats).set({ status: 'running' }).where(eq(workbenchChats.id, chatId)),
      'a queued message': (_wbId, chatId) =>
        testDb.db.update(workbenchChats).set({ queuedMessages: [{ id: 'q1', text: 'next' }] as never }).where(eq(workbenchChats.id, chatId)),
      'a pending drain': (_wbId, chatId) => testDb.db.update(workbenchChats).set({ drainPending: true }).where(eq(workbenchChats.id, chatId)),
      'a running background job': (wbId, chatId) =>
        testDb.db.insert(workbenchBackgroundJobs).values({
          id: `job-${wbId}`, workbenchId: wbId, chatId, workspaceId: 'ws-a', sandboxId: 'sb', name: 'tests',
          command: 'npm test', cwd: '/work/repo', durableKey: 'k', marker: 'm',
        }),
      'a running script': (wbId) =>
        testDb.db.insert(workbenchScriptRuns).values({
          id: `run-${wbId}`, workbenchId: wbId, workspaceId: 'ws-a', sandboxId: 'sb', name: 'run', generation: 'g', owner: 'o',
        }),
      'a scheduled wake-up': (wbId, chatId) =>
        testDb.db.insert(workbenchWakeups).values({
          id: `wake-${wbId}`, workbenchId: wbId, chatId, workspaceId: 'ws-a', wakeAt: new Date(Date.now() + 60_000), reason: 'CI',
        }),
    };

    it.each([
      ['a running turn', 'The session works now.'],
      ['a queued message', 'The session works now.'],
      ['a pending drain', 'The session works now.'],
      ['a running background job', 'The session has a running background job.'],
      ['a running script', 'The session runs a script.'],
      ['a scheduled wake-up', 'The session has a scheduled wake-up.'],
    ])('keeps a session with %s and archives the others', async (kind, error) => {
      const busy = await createLocalWorkbench();
      const free = await createLocalWorkbench();
      await makeBusy[kind]!(busy.id, await chatIdOf(busy.id));
      const res = await call('POST', '/workbenches/archive', { ids: [busy.id, free.id] });
      expect(res.status).toBe(200);
      expect(res.body.data.archived.map((w: Loose) => w.id)).toEqual([free.id]);
      expect(res.body.data.failed).toEqual([{ id: busy.id, error, busy: true }]);
      expect((await getWorkbench(busy.id))?.archivedAt).toBeNull();
      expect((await getWorkbench(free.id))?.archivedAt).not.toBeNull();
    });

    it.each([
      ['an ended background job', (wbId: string, chatId: string) =>
        testDb.db.insert(workbenchBackgroundJobs).values({
          id: `job-${wbId}`, workbenchId: wbId, chatId, workspaceId: 'ws-a', sandboxId: 'sb', name: 'tests',
          command: 'npm test', cwd: '/work/repo', durableKey: 'k', marker: 'm', status: 'exited', exitCode: 0,
        })],
      ['an ended script', (wbId: string) =>
        testDb.db.insert(workbenchScriptRuns).values({
          id: `run-${wbId}`, workbenchId: wbId, workspaceId: 'ws-a', sandboxId: 'sb', name: 'run', generation: 'g', owner: 'o', running: false,
        })],
      ['a fired wake-up', (wbId: string, chatId: string) =>
        testDb.db.insert(workbenchWakeups).values({
          id: `wake-${wbId}`, workbenchId: wbId, chatId, workspaceId: 'ws-a', wakeAt: new Date(), reason: 'CI', status: 'fired', firedAt: new Date(),
        })],
    ])('archives a session with %s', async (_kind, seed) => {
      const wb = await createLocalWorkbench();
      await seed(wb.id, await chatIdOf(wb.id));
      const res = await call('POST', '/workbenches/archive', { ids: [wb.id] });
      expect(res.body.data).toMatchObject({ failed: [] });
      expect(res.body.data.archived.map((w: Loose) => w.id)).toEqual([wb.id]);
    });

    it.each(Object.keys(makeBusy))('keeps a session when %s starts before the archive claim', async (kind) => {
      const wb = await createLocalWorkbench();
      const chatId = await chatIdOf(wb.id);
      const source = vi.spyOn(idleArchive, 'archiveBoxSource').mockImplementationOnce(async () => {
        await makeBusy[kind]!(wb.id, chatId);
        return 'running';
      });

      const res = await call('POST', '/workbenches/archive', { ids: [wb.id] });
      expect(source).toHaveBeenCalledWith(wb.id);
      expect(res.body.data).toEqual({
        archived: [], failed: [{ id: wb.id, error: expect.any(String), busy: true }],
      });
      expect(await getWorkbench(wb.id)).toMatchObject({ archivedAt: null, archivePendingAt: null });
      if (kind === 'a running background job') {
        expect((await testDb.db.select().from(workbenchBackgroundJobs))[0].status).toBe('running');
      }
      if (kind === 'a scheduled wake-up') {
        expect((await testDb.db.select().from(workbenchWakeups))[0].status).toBe('scheduled');
      }
    });

    it('archives a session after its last payer-blocked message is deleted', async () => {
      const wb = await createLocalWorkbench();
      const chatId = await chatIdOf(wb.id);
      const queuedAt = new Date().toISOString();
      await insertChat({ id: 'blocked-chat', workbenchId: wb.id, workspaceId: 'ws-a', title: 'Blocked', agent: 'claude' });
      await claimOrEnqueue(chatId, { id: 'running', text: 'work', queuedAt }, true);
      const blocked = await claimOrEnqueue('blocked-chat', {
        id: 'queued', text: 'wait', queuedAt, payer: { userId: 'owner-a', workspaceId: 'ws-a' },
      }, true);
      expect(blocked?.payerBlocked).toBe(true);
      const removed = await call('DELETE', '/workbenches/chats/blocked-chat/queue/queued');
      expect(removed.status).toBe(200);
      expect(removed.body.data.queuedMessages).toEqual([]);
      await finishTurn(chatId, { finalStatus: 'idle', statusMessage: null, drain: true });
      const res = await call('POST', '/workbenches/archive', { ids: [wb.id] });
      expect(res.body.data.failed).toEqual([]);
      expect(res.body.data.archived.map((row: Loose) => row.id)).toEqual([wb.id]);
    });

    it('archives a session after its pending chat is closed', async () => {
      const wb = await createLocalWorkbench();
      const chatId = await chatIdOf(wb.id);
      await makeBusy['a pending drain']!(wb.id, chatId);
      expect((await call('DELETE', `/workbenches/chats/${chatId}`)).status).toBe(200);
      const [closed] = await testDb.db.select().from(workbenchChats).where(eq(workbenchChats.id, chatId));
      expect(closed).toMatchObject({ closedAt: expect.any(Date), drainPending: false });

      const res = await call('POST', '/workbenches/archive', { ids: [wb.id] });
      expect(res.body.data.failed).toEqual([]);
      expect(res.body.data.archived.map((row: Loose) => row.id)).toEqual([wb.id]);
    });

    it.each([
      ['no body', undefined],
      ['no ids', {}],
      ['an empty list', { ids: [] }],
      ['a string', { ids: 'wb-1' }],
      ['a non-string id', { ids: ['wb-1', 7] }],
      ['an empty id', { ids: [''] }],
      ['too many ids', { ids: Array.from({ length: 201 }, (_, i) => `wb-${i}`) }],
    ])('refuses %s with 400', async (_name, body) => {
      expect((await call('POST', '/workbenches/archive', body)).status).toBe(400);
    });

    it('refuses with 403 when sessions are turned off', async () => {
      const wb = await createLocalWorkbench();
      vi.stubEnv('WORKBENCHES_ENABLED', 'false');
      resetFeatureFlagsForTests();
      const res = await call('POST', '/workbenches/archive', { ids: [wb.id] });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('workbenches_unavailable');
      expect((await getWorkbench(wb.id))?.archivedAt).toBeNull();
    });
  });

  describe('archive and restore', () => {
    it('answers immediately, then saves and deletes the box', async () => {
      const wb = await createSandboxWorkbench();
      const store = memoryWorkObjectStore();
      setWorkObjectStoreForTests(store);
      const bundle = 'pretend bundle';
      const sum = createHash('sha256').update(bundle).digest('hex');
      scriptedFleet((script) => {
        if (isWorkSaveScript(script, 'archive')) return { stdout: `BUNDLE ${'d'.repeat(40)} 4070944800 - ${bundle.length} ${sum}\n` };
        if (script.startsWith('dd if=/dev/shm/talyn-work-')) return { stdout: bundle };
        return null;
      });
      const res = await call('POST', `/workbenches/${wb.id}/archive`);
      expect(res.body.data).toMatchObject({ status: 'archived' });
      await settleArchivesForTests();
      expect((await getWorkbench(wb.id))?.sandboxState).toBe('deleted');
      expect(res.body.data.archivedAt).toBeTruthy();
      expect(fleet.deleted).toEqual([`${sandboxIdFor(wb.id)}`]);
      // Saved into Talyn's storage, and nothing pushed anywhere.
      expect(fleet.scripts.some((s) => isWorkSaveScript(s, 'archive'))).toBe(true);
      expect(fleet.scripts.some((s) => s.includes('git push'))).toBe(false);
      const meta = JSON.parse(store.objects.get(`ws-a/${wb.id}/archive/meta.json`)!.toString());
      expect(meta).toMatchObject({ kind: 'archive', sha: 'd'.repeat(40), size: bundle.length, sha256: sum, parts: 1 });
      expect(store.objects.get(`ws-a/${wb.id}/archive/${meta.generation}/part-00000`)?.toString()).toBe(bundle);
      expect((await call('GET', '/workbenches?workspaceId=ws-a')).body.data).toEqual([]);
      expect((await call('GET', '/workbenches?workspaceId=ws-a&includeArchived=true')).body.data).toHaveLength(1);
    });

    it('keeps the box when the work could not be saved', async () => {
      const wb = await createSandboxWorkbench();
      scriptedFleet((script) => (isWorkSaveScript(script, 'archive') ? { exitCode: 1, stderr: 'remote: Permission denied' } : null));
      const res = await call('POST', `/workbenches/${wb.id}/archive`);
      expect(res.status).toBe(200);
      await settleArchivesForTests();
      expect((await getWorkbench(wb.id))?.statusMessage).toContain('Permission denied');
      expect(fleet.deleted).toEqual([]);
      expect((await getWorkbench(wb.id))?.archivedAt).not.toBeNull();
    });

    it('restores onto a new box, forgets the old sessions, and puts the saved work back', async () => {
      const wb = await createSandboxWorkbench({ internetAccess: false });
      const chatId = await chatIdOf(wb.id);
      await updateChat(chatId, { agentSessionId: 'old-session' });
      await call('POST', `/workbenches/${wb.id}/archive`);
      fleet.scripts.length = 0;

      const res = await call('POST', `/workbenches/${wb.id}/restore`);
      expect(res.body.data).toMatchObject({ status: 'provisioning', archivedAt: null, sandboxId: `${sandboxIdFor(wb.id, 1)}` });
      await vi.waitFor(async () => expect((await getWorkbench(wb.id))?.status).toBe('ready'));
      expect(fleet.created.map((c) => c.id)).toEqual([`${sandboxIdFor(wb.id)}`, `${sandboxIdFor(wb.id, 1)}`]);
      expect(fleet.created.map((c) => c.policy?.egress)).toEqual([undefined, undefined]);
      // Nothing was saved (the fake box is clean), so there is nothing to put back.
      expect(fleet.scripts.some((s) => s.includes('git read-tree "$cp"'))).toBe(false);
      expect((await getChat(chatId))?.agentSessionId).toBeNull();
      const page = await call('GET', `/workbenches/chats/${chatId}/events`);
      expect(page.body.data.events.at(-1).event).toMatchObject({ type: 'system', subtype: 'sandbox_restored' });
    });

    it('deletes the workbench, its box and its rows', async () => {
      const wb = await createSandboxWorkbench();
      expect((await call('DELETE', `/workbenches/${wb.id}`)).status).toBe(200);
      expect(fleet.deleted).toEqual([`${sandboxIdFor(wb.id)}`]);
      expect(await getWorkbench(wb.id)).toBeNull();
      expect(emitted.at(-1)).toMatchObject({ type: 'workbench:deleted', payload: { id: wb.id } });
    });
  });

  describe('waking a session\'s box', () => {
    const wake = (id: string, user?: string) => call('POST', `/workbenches/${id}/wake`, undefined, user);

    it('skips a local workbench', async () => {
      const wb = await createLocalWorkbench();
      const res = await wake(wb.id);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ status: 'skipped' });
    });

    it('skips a session that is not ready', async () => {
      const wb = await createSandboxWorkbench();
      await call('POST', `/workbenches/${wb.id}/archive`);
      expect((await wake(wb.id)).body.data).toEqual({ status: 'skipped' });
    });

    it('answers awake for a running box and does not resume it', async () => {
      const wb = await createSandboxWorkbench();
      const res = await wake(wb.id);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ status: 'awake' });
      expect(fleet.resumes).toBe(0);
    });

    it('resumes a suspended box once for two quick calls', async () => {
      const wb = await createSandboxWorkbench();
      fleet.sandboxStatus = 'suspended';
      const first = await wake(wb.id);
      const second = await wake(wb.id);
      expect(first.status).toBe(202);
      expect(first.body.data).toEqual({ status: 'resuming' });
      expect(second.status).toBe(202);
      expect(fleet.resumes).toBe(1);
    });

    it('does not fail the call when the resume fails', async () => {
      const wb = await createSandboxWorkbench();
      fleet.sandboxStatus = 'suspended';
      vi.spyOn(fleet, 'resumeSandbox').mockRejectedValue(new Error('boom'));
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      expect((await wake(wb.id)).status).toBe(202);
    });

    it('starts the move for a stale golden and does not resume', async () => {
      const wb = await createSandboxWorkbench();
      fleet.sandboxStatus = 'suspended';
      fleet.goldenStale = true;
      vi.mocked(startStaleGoldenMove).mockResolvedValueOnce(true);
      const res = await wake(wb.id);
      expect(res.status).toBe(202);
      expect(res.body.data).toEqual({ status: 'moving' });
      expect(vi.mocked(startStaleGoldenMove).mock.calls.at(-1)?.[0]).toMatchObject({ id: wb.id });
      expect(fleet.resumes).toBe(0);
    });

    it("answers 404 for another owner's workbench and 404 for an unknown one", async () => {
      const wb = await createSandboxWorkbench();
      expect((await wake(wb.id, 'owner-b')).status).toBe(404);
      expect((await wake('nope')).status).toBe(404);
    });
  });

  describe('readiness', () => {
    const ANTIGRAVITY_OFF = { code: 'flag_off', message: 'Antigravity is not enabled for this workspace.' };
    const readiness = async (user = 'owner-a') => call('GET', '/workbenches/readiness?workspaceId=ws-a', undefined, user);

    it('answers ready with both agents when everything is in place', async () => {
      const res = await readiness();
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        sandbox: { ok: true, reasons: [], agents: { claude: { ok: true }, codex: { ok: true }, antigravity: { ok: false, reason: ANTIGRAVITY_OFF } } },
      });
    });

    it('returns a composer default from the workspace subscription usage', async () => {
      const fetchedAt = new Date().toISOString();
      const envelope = { v: 1, iv: '', ct: '', tag: '' } as const;
      const credential = { accessTokenEnc: envelope, refreshTokenEnc: envelope, expiresAt: fetchedAt };
      const usage = (usedPercent: number) => ({ fetchedAt, windows: [{ key: 'session', label: '5-hour', usedPercent, resetsAt: null }] });
      await testDb.db.insert(fleetAccounts).values([
        { id: 'claude', workspaceId: 'ws-a', agent: 'claude', kind: 'claude_oauth', label: 'Claude', priority: 1, credential, usage: usage(100) },
        { id: 'codex', workspaceId: 'ws-a', agent: 'codex', kind: 'codex_oauth', label: 'Codex', priority: 1, credential: { ...credential, accountId: 'codex' }, usage: usage(20) },
        { id: 'other-claude', workspaceId: 'ws-b', agent: 'claude', kind: 'claude_oauth', label: 'Claude', priority: 1, credential, usage: usage(20) },
      ]);
      const res = await readiness();
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        sandbox: { ok: true, reasons: [], agents: { claude: { ok: true }, codex: { ok: true }, antigravity: { ok: false, reason: ANTIGRAVITY_OFF } }, usageFallback: 'codex' },
      });
    });

    it.each([
      ['the shipped Sonnet model', {}, undefined],
      ['a configured Opus model', { fleetModels: { claude: 'claude-opus-5' } }, 'claude'],
    ] as const)('checks the usage limit for %s', async (_name, settings, expected) => {
      await testDb.db.update(workspaces).set({ settings }).where(eq(workspaces.id, 'ws-a'));
      const fetchedAt = new Date().toISOString();
      const envelope = { v: 1, iv: '', ct: '', tag: '' } as const;
      const credential = { accessTokenEnc: envelope, refreshTokenEnc: envelope, expiresAt: fetchedAt };
      const sessionWindow = { key: 'session', label: '5-hour', resetsAt: null };
      await testDb.db.insert(fleetAccounts).values([
        { id: 'claude', workspaceId: 'ws-a', agent: 'claude', kind: 'claude_oauth', label: 'Claude', priority: 1, credential,
          usage: { fetchedAt, windows: [{ ...sessionWindow, usedPercent: 20 }, { key: 'sonnet_weekly', label: 'Weekly (Sonnet)', resetsAt: null, usedPercent: 100, scopeModel: 'Sonnet' }] } },
        { id: 'codex', workspaceId: 'ws-a', agent: 'codex', kind: 'codex_oauth', label: 'Codex', priority: 1, credential: { ...credential, accountId: 'codex' },
          usage: { fetchedAt, windows: [{ ...sessionWindow, usedPercent: 100 }] } },
      ]);
      const res = await readiness();
      expect(res.status).toBe(200);
      expect(res.body.data.sandbox.usageFallback).toBe(expected);
    });

    it.each([
      ['flag_off', () => vi.stubEnv('WORKBENCHES_ENABLED', 'false'), /WORKBENCHES_ENABLED=false/],
      ['fleet_disabled', () => (fleetRegistered = false), /FLEET_ENABLED=true/],
      ['fleet_not_deployed', () => vi.stubEnv('FLEET_API_TOKEN', ''), /set FLEET_PINNED_ENDPOINT and FLEET_GATEWAY_TOKEN\./],
      [
        'fleet_not_deployed',
        () => {
          vi.stubEnv('FLEET_PINNED_ENDPOINT', 'https://gateway.example');
          vi.stubEnv('FLEET_API_TOKEN', '');
        },
        /set FLEET_GATEWAY_TOKEN\.$/,
      ],
      ['fleet_not_allowed', () => vi.stubEnv('FLEET_ALLOWED', 'false'), /FLEET_ALLOWED=false/],
    ] as const)('reports %s as a reason, with words that say what to do', async (code, setup, message) => {
      setup();
      resetFeatureFlagsForTests();
      const res = await readiness();
      expect(res.status).toBe(200);
      expect(res.body.data.sandbox.ok).toBe(false);
      expect(res.body.data.sandbox.reasons).toHaveLength(1);
      expect(res.body.data.sandbox.reasons[0].code).toBe(code);
      expect(res.body.data.sandbox.reasons[0].message).toMatch(message);
    });

    it.each([
      ['codex not connected', { claudeToken: 'c' }, [], { claude: true, codex: 'agent_not_connected' }, true, null],
      ['claude not connected', { openaiKey: 'o' }, [], { claude: 'agent_not_connected', codex: true }, true, null],
      ['claude needs a new sign-in', { claudeToken: 'c', openaiKey: 'o' }, ['claude'], { claude: 'agent_reauth_required', codex: true }, true, null],
      [
        'nothing connected',
        null,
        [],
        { claude: 'agent_not_connected', codex: 'agent_not_connected' },
        false,
        { code: 'agent_not_connected', message: 'Connect Claude or Codex to start a session.' },
      ],
      [
        'both need a new sign-in',
        { claudeToken: 'c', openaiKey: 'o' },
        ['claude', 'codex'],
        { claude: 'agent_reauth_required', codex: 'agent_reauth_required' },
        false,
        { code: 'agent_reauth_required', message: 'Reconnect Claude and Codex to start a session. The sign-in has expired.' },
      ],
      [
        'one needs a new sign-in and one is not connected',
        { claudeToken: 'c' },
        ['claude'],
        { claude: 'agent_reauth_required', codex: 'agent_not_connected' },
        false,
        { code: 'agent_reauth_required', message: 'Reconnect Claude to start a session. The sign-in has expired.' },
      ],
    ] as const)('reports each agent on its own: %s', async (_name, held, needsReauth, expected, sandboxOk, reason) => {
      creds = held;
      reauth = [...needsReauth];
      const { sandbox } = (await readiness()).body.data;
      expect(sandbox.ok).toBe(sandboxOk);
      expect(sandbox.reasons).toEqual(reason ? [reason] : []);
      for (const agent of ['claude', 'codex'] as const) {
        const want = expected[agent];
        if (want === true) expect(sandbox.agents[agent]).toEqual({ ok: true });
        else {
          expect(sandbox.agents[agent].ok).toBe(false);
          expect(sandbox.agents[agent].reason.code).toBe(want);
          expect(sandbox.agents[agent].reason.message).toMatch(/Settings → Talyn Fleet/);
        }
      }
    });

    it('keeps a global reason first when no agent is connected either', async () => {
      creds = null;
      fleetRegistered = false;
      const { sandbox } = (await readiness()).body.data;
      expect(sandbox.reasons.map((r: { code: string }) => r.code)).toEqual(['fleet_disabled']);
    });

    it("answers 404 for another owner's workspace and 400 with no workspace", async () => {
      expect((await readiness('owner-b')).status).toBe(404);
      expect((await call('GET', '/workbenches/readiness')).status).toBe(400);
    });

    it.each([
      ['fleet_not_deployed', 503, () => vi.stubEnv('FLEET_API_TOKEN', '')],
      ['fleet_disabled', 503, () => (fleetRegistered = false)],
      ['fleet_not_allowed', 403, () => vi.stubEnv('FLEET_ALLOWED', 'false')],
      ['agent_reauth_required', 409, () => (reauth = ['claude', 'codex'])],
    ] as const)('refuses to create a sandbox workbench on %s, and inserts nothing', async (code, status, setup) => {
      setup();
      resetFeatureFlagsForTests();
      const res = await call('POST', '/workbenches', {
        workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'sandbox', agent: 'claude', prompt: 'hi',
      });
      expect([res.status, res.body.code]).toEqual([status, code]);
      expect(res.body.error).toBeTruthy();
      expect(fleet.created).toEqual([]);
      expect((await call('GET', '/workbenches?workspaceId=ws-a&includeArchived=true')).body.data).toEqual([]);
    });

    it('still creates a local workbench, with its first chat embedded, when the fleet is not deployed', async () => {
      vi.stubEnv('FLEET_API_TOKEN', '');
      const res = await call('POST', '/workbenches', {
        workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'local', agent: 'codex', deviceId: 'dev-1', localPath: '/tmp/wt', prompt: 'go',
      });
      expect(res.status).toBe(200);
      expect(res.body.data.chats).toHaveLength(1);
      expect(res.body.data.chats[0]).toMatchObject({ workbenchId: res.body.data.id, agent: 'codex', status: 'idle' });
      expect(res.body.data.chats[0].queuedMessages.map((m: Loose) => m.text)).toEqual(['go']);
    });
  });

  describe('a failed start', () => {
    const NOT_DEPLOYED = 'Talyn Fleet is not configured on this backend: set FLEET_PINNED_ENDPOINT and FLEET_GATEWAY_TOKEN.';

    /** A sandbox workbench whose box could not be created, settled at `error`. */
    async function createFailedWorkbench(err: Error = new FleetNotDeployedError(), extra: Record<string, unknown> = {}): Promise<Loose> {
      fleet.createSandbox = async () => {
        throw err;
      };
      const res = await call('POST', '/workbenches', {
        workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'sandbox', agent: 'claude', ...extra,
      });
      expect(res.status).toBe(200);
      const chatId = await chatIdOf(res.body.data.id);
      await vi.waitFor(async () => {
        expect((await getWorkbench(res.body.data.id))?.status).toBe('error');
        expect((await getChat(chatId))?.status).toBe('error');
      }, { timeout: 5000 });
      return res.body.data;
    }

    const restoreCreate = () => {
      fleet.createSandbox = FakeFleet.prototype.createSandbox;
    };

    it('shows why, marks the box as failed, and keeps the queue for a retry', async () => {
      const wb = await createFailedWorkbench(new FleetNotDeployedError(), { prompt: 'add a readme' });
      expect(await getWorkbench(wb.id)).toMatchObject({ status: 'error', sandboxState: 'error', statusMessage: NOT_DEPLOYED });

      const got = (await call('GET', `/workbenches/${wb.id}`)).body.data;
      expect(got).toMatchObject({ status: 'error', sandboxState: 'error', error: NOT_DEPLOYED });
      expect(got.chats[0]).toMatchObject({ status: 'error', queuedMessages: [expect.objectContaining({ text: 'add a readme' })] });

      const page = await call('GET', `/workbenches/chats/${got.chats[0].id}/events`);
      expect(page.body.data.events.at(-1).event).toMatchObject({
        type: 'system',
        subtype: 'workbench_failed',
        text: `This session failed to start: ${NOT_DEPLOYED} Your message is still queued. Retry sends it.`,
        queuedMessages: [expect.objectContaining({ text: 'add a readme' })],
      });

      const updates = emitted.filter((e) => e.type === 'workbench:updated').map((e) => (e.payload as Loose).workbench);
      expect(updates.at(-1)).toMatchObject({ status: 'error', sandboxState: 'error', error: NOT_DEPLOYED });
      const chats = emitted.filter((e) => e.type === 'workbench:chat').map((e) => (e.payload as Loose).chat);
      expect(chats.at(-1)).toMatchObject({ status: 'error', queuedMessages: [expect.objectContaining({ text: 'add a readme' })] });
    });

    it('sends the first prompt when a retry comes up', async () => {
      const wb = await createFailedWorkbench(new FleetNotDeployedError(), { prompt: 'add a readme' });
      restoreCreate();
      expect((await call('POST', `/workbenches/${wb.id}/retry`)).status).toBe(200);
      const chatId = await chatIdOf(wb.id);
      await vi.waitFor(async () => {
        expect(fleet.execs.some((e) => isAgentTurn(e.script))).toBe(true);
        expect((await getChat(chatId))?.queuedMessages).toEqual([]);
      }, { timeout: 5000 });
      const { events } = (await call('GET', `/workbenches/chats/${chatId}/events`)).body.data;
      expect(JSON.stringify(events)).toContain('add a readme');
    });

    // An unreachable fleet no longer fails a start: the provision waits for a
    // free sandbox (workbenchProvisionCapacityWait.test.ts). Its words still
    // reach a person on every other path, and must never name the endpoint.
    it('words an unreachable fleet for a person, never the private endpoint', () => {
      const text = userFacingError(new FleetCapacityError('http://10.0.0.7:8080 refused', undefined, 'unreachable'));
      expect(text).toBe('The sandbox runners are not reachable right now. Try again shortly.');
      expect(text).not.toContain('10.0.0.7');
    });

    it.each([
      ['a fleet refusal', new FleetHttpError('provider must be anthropic or openai', 400), 'Talyn Fleet refused the request: provider must be anthropic or openai'],
      ['a plain fault', new Error('boom'), 'boom'],
    ])('words %s for a person, never the private endpoint', async (_name, err, message) => {
      const wb = await createFailedWorkbench(err);
      const got = (await call('GET', `/workbenches/${wb.id}`)).body.data;
      expect(got.error).toBe(message);
      expect(got.error).not.toContain('10.0.0.7');
    });

    it('refuses a message with 409 not_ready instead of queueing it', async () => {
      const wb = await createFailedWorkbench();
      const chatId = await chatIdOf(wb.id);
      const res = await call('POST', `/workbenches/chats/${chatId}/messages`, { text: 'hello?' });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'not_ready', error: 'This session failed to start; retry it.' });
      expect((await getChat(chatId))?.queuedMessages).toEqual([]);
    });

    it('refuses a message to an archived workbench with 409 not_ready', async () => {
      const wb = await createSandboxWorkbench();
      await call('POST', `/workbenches/${wb.id}/archive`);
      const res = await call('POST', `/workbenches/chats/${await chatIdOf(wb.id)}/messages`, { text: 'hi' });
      expect(res.body).toMatchObject({ code: 'not_ready', error: 'This session is archived. Restore it first.' });
      expect(res.status).toBe(409);
    });

    it('still queues a message while the workbench is starting', async () => {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      scriptedFleet(async (script) => {
        if (script.includes('git clone')) await held;
        return null;
      });
      const res = await call('POST', '/workbenches', { workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'sandbox', agent: 'claude' });
      const sent = await call('POST', `/workbenches/chats/${await chatIdOf(res.body.data.id)}/messages`, { text: 'queued' });
      expect([sent.status, sent.body.data]).toEqual([200, { queued: true }]);
      release();
      await vi.waitFor(async () => expect((await getWorkbench(res.body.data.id))?.status).toBe('ready'));
    });

    it('retries onto a new sandbox id, puts the chat back to idle, and becomes ready', async () => {
      const wb = await createFailedWorkbench();
      restoreCreate();
      const res = await call('POST', `/workbenches/${wb.id}/retry`);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        status: 'provisioning', sandboxState: 'creating', error: null, sandboxId: `${sandboxIdFor(wb.id, 1)}`,
      });
      expect(fleet.deleted).toEqual([`${sandboxIdFor(wb.id)}`]);
      await vi.waitFor(async () => expect((await getWorkbench(wb.id))?.status).toBe('ready'));
      expect(fleet.created.map((c) => c.id)).toEqual([`${sandboxIdFor(wb.id, 1)}`]);
      expect((await getChat(await chatIdOf(wb.id)))?.status).toBe('idle');
    });

    it('retries a workbench stuck while it starts onto a new sandbox id', async () => {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      scriptedFleet(async (script) => {
        if (script.includes('git clone')) await held;
        return null;
      });
      const created = await call('POST', '/workbenches', { workspaceId: 'ws-a', repositoryId: 'repo-a', runtime: 'sandbox', agent: 'claude' });
      const id = created.body.data.id;
      await vi.waitFor(async () => expect(fleet.created.map((c) => c.id)).toEqual([`${sandboxIdFor(id)}`]));
      const res = await call('POST', `/workbenches/${id}/retry`);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'provisioning', sandboxState: 'creating', sandboxId: `${sandboxIdFor(id, 1)}` });
      expect(fleet.deleted).toEqual([`${sandboxIdFor(id)}`]);
      release();
      await vi.waitFor(async () => {
        await sweepStrandedProvisions();
        expect((await getWorkbench(id))?.status).toBe('ready');
      }, { timeout: 5000 });
      expect(await getWorkbench(id)).toMatchObject({ sandboxId: `${sandboxIdFor(id, 1)}` });
      expect(fleet.created.map((c) => c.id)).toEqual([`${sandboxIdFor(id)}`, `${sandboxIdFor(id, 1)}`]);
    });

    it('retries past a half-made box the fleet cannot be holding', async () => {
      const wb = await createFailedWorkbench();
      restoreCreate();
      fleet.deleteSandbox = async () => {
        throw new FleetNotDeployedError();
      };
      expect((await call('POST', `/workbenches/${wb.id}/retry`)).status).toBe(200);
      await vi.waitFor(async () => expect((await getWorkbench(wb.id))?.status).toBe('ready'));
    });

    it('refuses a retry, and changes nothing, while the fleet is still not deployed', async () => {
      const wb = await createFailedWorkbench();
      vi.stubEnv('FLEET_API_TOKEN', '');
      const res = await call('POST', `/workbenches/${wb.id}/retry`);
      expect([res.status, res.body.code]).toEqual([503, 'fleet_not_deployed']);
      expect(res.body.error).toBe(NOT_DEPLOYED);
      expect(fleet.deleted).toEqual([]);
      expect(await getWorkbench(wb.id)).toMatchObject({ status: 'error', sandboxId: `${sandboxIdFor(wb.id)}` });
    });

    it.each([
      ['a ready workbench', 'not_failed', async () => (await createSandboxWorkbench()).id],
      ['a local workbench', 'local_runtime', async () => (await createLocalWorkbench()).id],
      ['an archived workbench', 'not_ready', async () => {
        const wb = await createSandboxWorkbench();
        await call('POST', `/workbenches/${wb.id}/archive`);
        return wb.id;
      }],
    ] as const)('refuses to retry %s with 409 %s', async (_name, code, make) => {
      const id = await make();
      const res = await call('POST', `/workbenches/${id}/retry`);
      expect([res.status, res.body.code]).toEqual([409, code]);
    });

    it("answers 404 to a retry of another owner's workbench", async () => {
      const wb = await createFailedWorkbench();
      expect((await call('POST', `/workbenches/${wb.id}/retry`, undefined, 'owner-b')).status).toBe(404);
    });

    it('keeps a pending archive when the fleet is not deployed', async () => {
      const wb = await createFailedWorkbench();
      fleet.deleteSandbox = async () => {
        throw new FleetNotDeployedError();
      };
      const res = await call('POST', `/workbenches/${wb.id}/archive`);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'archived' });
      await settleArchivesForTests();
      expect((await getWorkbench(wb.id))?.archivePendingAt).not.toBeNull();
    });

    it('archives a failed workbench that never had a sandbox id, without calling the fleet', async () => {
      const wb = await createFailedWorkbench();
      await updateWorkbench(wb.id, { sandboxId: null });
      const res = await call('POST', `/workbenches/${wb.id}/archive`);
      expect(res.body.data).toMatchObject({ status: 'archived' });
      expect(fleet.deleted).toEqual([]);
      expect(fleet.scripts).toEqual([]);
    });

    it('keeps the archive pending when its box cannot be deleted', async () => {
      const wb = await createSandboxWorkbench();
      fleet.deleteSandbox = async () => {
        throw new FleetNotDeployedError();
      };
      const res = await call('POST', `/workbenches/${wb.id}/archive`);
      expect(res.status).toBe(200);
      await settleArchivesForTests();
      expect((await getWorkbench(wb.id))?.archivePendingAt).not.toBeNull();
      expect((await getWorkbench(wb.id))?.archivedAt).not.toBeNull();
    });

    it('records a fleet failure after answering the archive request', async () => {
      const wb = await createSandboxWorkbench();
      scriptedFleet((script) => {
        if (isWorkSaveScript(script, 'archive')) throw new FleetCapacityError('http://10.0.0.7:8080 down', undefined, 'unreachable');
        return null;
      });
      const res = await call('POST', `/workbenches/${wb.id}/archive`);
      expect(res.status).toBe(200);
      await settleArchivesForTests();
      expect((await getWorkbench(wb.id))?.statusMessage).toBe('The sandbox runners are not reachable right now. Try again shortly.');
    });
  });

  describe('files, diff and scripts', () => {
    it.each(['config', 'files', 'changes', 'diff'])('waits for the sandbox before reading %s', async (route) => {
      const wb = await createSandboxWorkbench();
      await updateWorkbench(wb.id, { status: 'moving' });
      const scripts = fleet.scripts.length;
      let answered = false;
      const request = call('GET', `/workbenches/${wb.id}/${route}`).then((response) => {
        answered = true;
        return response;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(answered).toBe(false);
      expect(fleet.scripts).toHaveLength(scripts);
      await updateWorkbench(wb.id, { status: 'ready' });
      expect((await request).status).toBe(200);
    });

    const detectionOutput = [
      `FILES ${Buffer.from('package.json\npackage-lock.json\nuv.lock\n').toString('base64')}`,
      `PACKAGE ${Buffer.from('{"scripts":{"dev":"vite"}}').toString('base64')}`,
    ].join('\n');

    it('returns detected commands without running them during setup', async () => {
      scriptedFleet((script) => script.includes('ls -A') ? { stdout: detectionOutput } : null);
      const wb = await createSandboxWorkbench();
      const res = await call('GET', `/workbenches/${wb.id}/config`);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        source: 'none',
        run: [],
        detected: {
          setup: { command: 'npm ci && uv sync', reason: 'from package-lock.json, uv.lock' },
          run: { command: 'npm run dev', reason: 'from the dev script in package.json' },
        },
      });
      expect(res.body.data.setup).toBeUndefined();
      expect(fleet.scripts.some((script) => script === 'npm ci && uv sync' || script === 'npm run dev')).toBe(false);
      expect(emitted.some((event) => event.type === 'workbench:script')).toBe(false);
    });

    it.each(['TALYN', 'CJSON', 'CTOML'])('does not detect commands when %s has config', async (label) => {
      const wb = await createSandboxWorkbench();
      const text = label === 'CJSON' ? '{"scripts":{"setup":"custom"}}' : '[scripts]\nsetup = "custom"';
      scriptedFleet((script) => script.includes('cat .talyn/settings.toml')
        ? { stdout: `${label} ${Buffer.from(text).toString('base64')}\n` } : null);
      const before = fleet.scripts.length;
      const res = await call('GET', `/workbenches/${wb.id}/config`);
      expect(res.body.data.setup.command).toBe('custom');
      expect(res.body.data.detected).toBeUndefined();
      expect(fleet.scripts.slice(before).some((script) => script.includes('ls -A'))).toBe(false);
    });

    it('saves newly detected commands and ignores client command text', async () => {
      const wb = await createSandboxWorkbench();
      scriptedFleet((script) => script.includes('ls -A') ? { stdout: detectionOutput } : null);
      const res = await call('POST', `/workbenches/${wb.id}/config/detected`, { setup: 'untrusted', content: 'untrusted' });
      expect(res.status).toBe(200);
      const write = fleet.scripts.find((script) => script.includes('base64 -d > .talyn/settings.toml'))!;
      expect(write).toBeDefined();
      expect(write).not.toContain('untrusted');
      const encoded = /printf '%s' '([A-Za-z0-9+/=]+)'/.exec(write)![1];
      expect(resolveWorkbenchConfig({ talynToml: Buffer.from(encoded, 'base64').toString('utf8') })).toMatchObject({
        setup: { command: 'npm ci && uv sync' },
        run: [{ command: 'npm run dev' }],
      });
      expect(write).toContain('set -C');
      for (const file of ['.talyn/settings.toml', 'conductor.json', '.conductor/settings.toml']) {
        expect(write).toContain(file);
      }
    });

    it.each(['read', 'write'])('returns 409 when config exists at the %s step', async (step) => {
      const wb = await createSandboxWorkbench();
      scriptedFleet((script) => {
        if (script.includes('ls -A')) return step === 'read' ? { exitCode: 3 } : { stdout: detectionOutput };
        if (script.includes('base64 -d > .talyn/settings.toml')) return { exitCode: 3 };
        return null;
      });
      const res = await call('POST', `/workbenches/${wb.id}/config/detected`);
      expect([res.status, res.body.code]).toEqual([409, 'config_exists']);
      expect(res.body.error).toContain('already exists');
    });

    it('refuses to save when nothing is detected', async () => {
      const wb = await createSandboxWorkbench();
      const res = await call('POST', `/workbenches/${wb.id}/config/detected`);
      expect([res.status, res.body.code]).toEqual([409, 'no_detected_scripts']);
      expect(fleet.scripts.some((script) => script.includes('base64 -d > .talyn/settings.toml'))).toBe(false);
    });

    it.each([['GET', 'config'], ['POST', 'config/detected']])('checks access for %s %s', async (method, route) => {
      const wb = await createSandboxWorkbench();
      const before = fleet.scripts.length;
      expect((await call(method, `/workbenches/${wb.id}/${route}`, undefined, 'owner-b')).status).toBe(404);
      await updateWorkbench(wb.id, { status: 'provisioning' });
      expect((await call(method, `/workbenches/${wb.id}/${route}`)).status).toBe(409);
      expect(fleet.scripts.length).toBe(before);
    });

    it('reads changes in both scopes and keeps the combined fields', async () => {
      const wb = await createSandboxWorkbench();
      const b64 = (s: string) => Buffer.from(s).toString('base64');
      scriptedFleet((script) =>
        script.includes('--numstat')
          ? {
              stdout: [
                `MB ${b64('a'.repeat(40))}`,
                `HEAD ${b64('b'.repeat(40) + '\n')}`,
                `NUMSTAT ${b64('3\t1\tsrc/a.ts\0')}`,
                `NAMES ${b64('M\0src/a.ts\0')}`,
                `UNCOMMITTED_NUMSTAT ${b64('1\t0\tsrc/a.ts\0')}`,
                `UNCOMMITTED_NAMES ${b64('M\0src/a.ts\0')}`,
                `COMMITTED_NUMSTAT ${b64('2\t1\tsrc/a.ts\0')}`,
                `COMMITTED_NAMES ${b64('M\0src/a.ts\0')}`,
                `UNTRACKED ${b64('new.txt\0')}`,
                `COUNTS ${b64('new.txt\t4\n')}`,
              ].join('\n'),
            }
          : null,
      );
      const res = await call('GET', `/workbenches/${wb.id}/changes`);
      expect(res.body.data).toEqual({
        base: 'a'.repeat(40),
        headSha: 'b'.repeat(40),
        uncommitted: [
          { path: 'new.txt', status: 'added', added: 4, removed: 0, binary: false },
          { path: 'src/a.ts', status: 'modified', added: 1, removed: 0, binary: false },
        ],
        committed: [{ path: 'src/a.ts', status: 'modified', added: 2, removed: 1, binary: false }],
        uncommittedStats: { added: 5, removed: 0, files: 2 },
        committedStats: { added: 2, removed: 1, files: 1 },
        files: [
          { path: 'new.txt', status: 'added', added: 4, removed: 0, binary: false },
          { path: 'src/a.ts', status: 'modified', added: 3, removed: 1, binary: false },
        ],
      });
      // The read itself stores the stat and tells the sidebar: no turn has to end first.
      await vi.waitFor(async () => expect(rowToWorkbench((await getWorkbench(wb.id))!)).toMatchObject({
        diffStat: res.body.data.uncommittedStats,
        committedStats: res.body.data.committedStats,
      }));
      expect(emitted.findLast((event) => event.type === 'workbench:updated')?.payload).toMatchObject({
        workbench: { id: wb.id, diffStat: res.body.data.uncommittedStats },
      });
      const updates = emitted.filter((event) => event.type === 'workbench:updated').length;
      await call('GET', `/workbenches/${wb.id}/changes`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(emitted.filter((event) => event.type === 'workbench:updated')).toHaveLength(updates);
      const updated = await refreshDiffStat((await getWorkbench(wb.id))!);
      expect(rowToWorkbench(updated)).toMatchObject({
        diffStat: res.body.data.uncommittedStats,
        uncommittedStats: res.body.data.uncommittedStats,
        committedStats: res.body.data.committedStats,
      });
      expect(emitted.findLast((event) => event.type === 'workbench:updated')?.payload).toMatchObject({
        workbench: expect.objectContaining({ uncommittedStats: res.body.data.uncommittedStats, committedStats: res.body.data.committedStats }),
      });
    });

    it.each(['uncommitted', 'committed', 'combined'])('passes the %s diff scope', async (scope) => {
      const wb = await createSandboxWorkbench();
      scriptedFleet((script) => script.includes('git diff --no-color') ? { stdout: 'scoped patch' } : null);
      const res = await call('GET', `/workbenches/${wb.id}/diff?path=src/a.ts&scope=${scope}`);
      expect(res.status).toBe(200);
      expect(res.body.data.patch).toBe('scoped patch');
      const script = fleet.scripts.findLast((s) => s.includes('git diff --no-color'))!;
      const comparison = scope === 'uncommitted' ? 'HEAD' : scope === 'committed' ? '"$mb" HEAD' : '"$mb"';
      expect(script).toContain(`--find-renames ${comparison} -- src/a.ts`);
    });

    it('refuses an invalid diff scope', async () => {
      const wb = await createSandboxWorkbench();
      const res = await call('GET', `/workbenches/${wb.id}/diff?scope=wrong`);
      expect([res.status, res.body.code]).toEqual([400, 'bad_scope']);
    });

    it.each([
      ['a text file', 'hello\n', { content: 'hello\n', binary: false }],
      ['a binary file', '\u0000\u0001png', { content: Buffer.from('\u0000\u0001png').toString('base64'), binary: true }],
    ])('reads %s', async (_name, content, expected) => {
      const wb = await createSandboxWorkbench();
      scriptedFleet((script) => (script.includes('wc -c') ? { stdout: content } : null));
      expect((await call('GET', `/workbenches/${wb.id}/file?path=src/a.ts`)).body.data).toEqual(expected);
    });

    it.each([
      ['../../etc/passwd', 400, 'bad_path'],
      ['/etc/passwd', 400, 'bad_path'],
    ])('refuses to read %s', async (path, status, code) => {
      const wb = await createSandboxWorkbench();
      const before = fleet.scripts.length;
      const res = await call('GET', `/workbenches/${wb.id}/file?path=${encodeURIComponent(path)}`);
      expect([res.status, res.body.code]).toEqual([status, code]);
      expect(fleet.scripts.length).toBe(before);
    });

    it.each([
      [3, 404, 'file_not_found'],
      [4, 413, 'file_too_large'],
    ])('maps the file read exit %i to %i', async (exitCode, status, code) => {
      const wb = await createSandboxWorkbench();
      scriptedFleet((script) => (script.includes('wc -c') ? { exitCode } : null));
      const res = await call('GET', `/workbenches/${wb.id}/file?path=a`);
      expect([res.status, res.body.code]).toEqual([status, code]);
    });

    it('lists files and returns a patch', async () => {
      const wb = await createSandboxWorkbench();
      scriptedFleet((script) => {
        if (script.startsWith('git ls-files --cached')) return { stdout: 'a.ts\0dir/b c.ts\0' };
        if (script.includes('git diff --no-color --find-renames')) return { stdout: 'diff --git a/a.ts b/a.ts\n' };
        return null;
      });
      expect((await call('GET', `/workbenches/${wb.id}/files`)).body.data).toEqual({ paths: ['a.ts', 'dir/b c.ts'] });
      expect((await call('GET', `/workbenches/${wb.id}/diff?path=a.ts`)).body.data).toEqual({ patch: 'diff --git a/a.ts b/a.ts\n' });
    });

    it('runs a script from the repository config and streams it as frames', async () => {
      const wb = await createSandboxWorkbench();
      const toml = Buffer.from('[scripts]\nrun = "npm run dev"\n').toString('base64');
      scriptedFleet((script) => {
        if (script.includes('cat .talyn/settings.toml')) return { stdout: `TALYN ${toml}\nCJSON \nCTOML \n` };
        if (script === 'npm run dev') return { stdout: ['ready on 3000', 'compiled'], exitCode: 0 };
        return null;
      });
      expect((await call('POST', `/workbenches/${wb.id}/scripts/run`)).status).toBe(200);
      await vi.waitFor(() => expect(emitted.some((e) => e.type === 'workbench:script' && (e.payload as Loose).stream === 'exit')).toBe(true));
      const frames = emitted.filter((e) => e.type === 'workbench:script').map((e) => e.payload as Loose);
      expect(frames.filter((f) => f.stream === 'stdout').map((f) => f.data).join('')).toBe('ready on 3000\ncompiled\n');
      expect(frames.at(-1)).toMatchObject({ workbenchId: wb.id, name: 'run', stream: 'exit', exitCode: 0 });
      expect((await call('POST', `/workbenches/${wb.id}/scripts/missing`)).body.code).toBe('script_not_found');
    });

    it('sends an action as a message, in the workbench\'s own words when it has them', async () => {
      const wb = await createSandboxWorkbench();
      await call('PATCH', `/workbenches/${wb.id}`, { settings: { prompts: { resolve_conflicts: 'Merge {{branch}} with {{baseBranch}}' } } });
      const res = await call('POST', `/workbenches/${wb.id}/actions/resolve_conflicts`);
      const chatId = await chatIdOf(wb.id);
      expect(res.body.data).toEqual({ chatId });
      await idle(chatId);
      const page = await call('GET', `/workbenches/chats/${chatId}/events`);
      expect(page.body.data.events.find((e: Loose) => e.event.type === 'user').event.message.content[0].text).toBe(`Merge ${wb.branch} with main`);
      expect((await call('POST', `/workbenches/${wb.id}/actions/dance`)).status).toBe(400);
    });

    it('refuses sandbox reads while the workbench is still provisioning', async () => {
      const wb = await createSandboxWorkbench();
      await updateWorkbench(wb.id, { status: 'provisioning' });
      const res = await call('GET', `/workbenches/${wb.id}/changes`);
      expect([res.status, res.body.code]).toEqual([409, 'not_ready']);
    });
  });

  describe('the changes of a sleeping box', () => {
    const b64 = (text: string) => Buffer.from(text).toString('base64');
    /** A box whose branch changed `path` by `added` lines. */
    const changesReply = (path: string, added: number): ExecReply => ({
      stdout: [
        `MB ${b64('a'.repeat(40))}`,
        `HEAD ${b64('b'.repeat(40))}`,
        `NUMSTAT ${b64(`${added}\t0\t${path}\0`)}`,
        `NAMES ${b64(`M\0${path}\0`)}`,
        `UNCOMMITTED_NUMSTAT ${b64(`${added}\t0\t${path}\0`)}`,
        `UNCOMMITTED_NAMES ${b64(`M\0${path}\0`)}`,
        `COMMITTED_NUMSTAT ${b64('')}`,
        `COMMITTED_NAMES ${b64('')}`,
        `UNTRACKED ${b64('')}`,
        `COUNTS ${b64('')}`,
      ].join('\n'),
    });
    const isChangesRead = (script: string) => script.includes('--numstat');
    const changesReads = () => fleet.scripts.filter(isChangesRead).length;
    let store: ReturnType<typeof memoryWorkObjectStore>;

    const storedSnapshot = (wb: Loose) => {
      const raw = store.objects.get(changesSnapshotKey({ workspaceId: wb.workspaceId, id: wb.id }));
      return raw ? JSON.parse(raw.toString('utf8')) : null;
    };

    /**
     * A running box read once (so a snapshot of `src/a.ts` is stored), then put
     * to sleep the way production does it: only the fleet's record changes. The
     * row keeps `sandboxState: 'running'`.
     */
    async function sleepingWorkbench(fleetStatus = 'suspended'): Promise<Loose> {
      let added = 1;
      scriptedFleet((script) => (isChangesRead(script) ? changesReply('src/a.ts', added) : null));
      const wb = await createSandboxWorkbench();
      // Provisioning reads the changes once; wait for its write so it cannot land later.
      await vi.waitFor(() => expect(storedSnapshot(wb)?.changes.files).toHaveLength(1));
      added = 3;
      const live = await call('GET', `/workbenches/${wb.id}/changes`);
      expect(live.body.data.snapshotAt).toBeUndefined();
      await vi.waitFor(() => expect(storedSnapshot(wb)?.changes.files[0].added).toBe(3));
      fleet.sandboxStatus = fleetStatus;
      resetSandboxStatusCacheForTests();
      vi.mocked(startStaleGoldenMove).mockClear();
      return wb;
    }

    /** The box wakes up: the fleet reports it idle again. */
    const wakeUp = () => {
      fleet.sandboxStatus = 'idle';
      resetSandboxStatusCacheForTests();
    };

    const expectStoredWithoutTouchingTheBox = async (wb: Loose) => {
      const before = { scripts: fleet.scripts.length, resumes: fleet.resumes };
      const res = await call('GET', `/workbenches/${wb.id}/changes`);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        files: [{ path: 'src/a.ts', added: 3 }],
        snapshotAt: storedSnapshot(wb).takenAt,
      });
      expect({ scripts: fleet.scripts.length, resumes: fleet.resumes }).toEqual(before);
      expect(startStaleGoldenMove).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      resetChangesSnapshotsForTests();
      resetSandboxStatusCacheForTests();
      store = memoryWorkObjectStore();
      setWorkObjectStoreForTests(store);
    });

    it('stores the whole list a live read of a running box produced', async () => {
      const wb = await sleepingWorkbench();
      const stored = storedSnapshot(wb);
      expect(stored).toMatchObject({
        version: 1,
        changes: {
          base: 'a'.repeat(40),
          headSha: 'b'.repeat(40),
          files: [{ path: 'src/a.ts', status: 'modified', added: 3, removed: 0, binary: false }],
          uncommittedStats: { added: 3, removed: 0, files: 1 },
        },
      });
      expect(Number.isNaN(Date.parse(stored.takenAt))).toBe(false);
    });

    it.each(['suspended', 'queued', 'starting'])(
      'answers from the stored list when the fleet reports the box %s, and never touches the box',
      async (fleetStatus) => {
        const wb = await sleepingWorkbench(fleetStatus);
        await expectStoredWithoutTouchingTheBox(wb);
        // A read never writes the sleep into the row.
        expect((await getWorkbench(wb.id))?.sandboxState).toBe('running');
      },
    );

    it.each(['lost', 'none', 'creating', 'error', 'suspended'])(
      'answers from the stored list when the row says the box is %s, whatever the fleet says',
      async (state) => {
        const wb = await sleepingWorkbench('idle');
        await updateWorkbench(wb.id, { sandboxState: state });
        await expectStoredWithoutTouchingTheBox(wb);
      },
    );

    it.each([
      ['the fleet does not answer', () => { fleet.getSandbox = async () => { throw new Error('fleet down'); }; }, false],
      ['the fleet no longer runs the box', () => { fleet.getSandbox = async (id: string) => ({ sandbox: { id, status: 'idle', goldenStale: false }, terminal: true }); }, true],
      ['the fleet reports the box stopped', () => { fleet.sandboxStatus = 'stopped'; }, true],
    ])('answers from the stored list when %s', async (_name, arrange, recovers) => {
      const recover = vi.spyOn(recovery, 'recoverLostSandbox').mockResolvedValue(undefined);
      const wb = await sleepingWorkbench('idle');
      arrange();
      resetSandboxStatusCacheForTests();
      await expectStoredWithoutTouchingTheBox(wb);
      // A lost box gets its replacement started, as a read of the box would have.
      expect(recover).toHaveBeenCalledTimes(recovers ? 1 : 0);
    });

    it('reads the box when the fleet does not answer and no list is stored', async () => {
      const wb = await sleepingWorkbench('idle');
      fleet.getSandbox = async () => { throw new Error('fleet down'); };
      resetSandboxStatusCacheForTests();
      store.objects.delete(changesSnapshotKey(wb));
      const before = changesReads();
      const res = await call('GET', `/workbenches/${wb.id}/changes`);
      expect(res.status).toBe(200);
      expect(res.body.data.snapshotAt).toBeUndefined();
      expect(changesReads()).toBe(before + 1);
    });

    it.each([
      ['no list is stored', (wb: Loose) => store.objects.delete(changesSnapshotKey(wb))],
      ['storage is not configured', () => setWorkObjectStoreForTests(null)],
      ['the stored list is not readable', (wb: Loose) => store.objects.set(changesSnapshotKey(wb), Buffer.from('{oops'))],
    ])('refuses without waking the sleeping box when %s', async (_name, arrange) => {
      const wb = await sleepingWorkbench();
      arrange(wb);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const before = { reads: changesReads(), resumes: fleet.resumes };
      const res = await call('GET', `/workbenches/${wb.id}/changes`);
      expect([res.status, res.body.code]).toEqual([409, 'snapshot_unavailable']);
      expect({ reads: changesReads(), resumes: fleet.resumes }).toEqual(before);
      expect(startStaleGoldenMove).not.toHaveBeenCalled();
    });

    it.each([
      ['the client asks for live (live=1)', '?live=1', () => undefined],
      ['the client asks for live (live=true)', '?live=true', () => undefined],
      ['live and no list is stored', '?live=1', (wb: Loose) => store.objects.delete(changesSnapshotKey(wb))],
    ])('reads the box as before when %s', async (_name, query, arrange) => {
      const wb = await sleepingWorkbench();
      arrange(wb);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const before = changesReads();
      const res = await call('GET', `/workbenches/${wb.id}/changes${query}`);
      expect(res.status).toBe(200);
      expect(res.body.data.snapshotAt).toBeUndefined();
      expect(res.body.data.files).toEqual([{ path: 'src/a.ts', status: 'modified', added: 3, removed: 0, binary: false }]);
      expect(changesReads()).toBe(before + 1);
      expect(startStaleGoldenMove).toHaveBeenCalled();
    });

    it.each(['idle', 'busy'])('reads a %s box live even when a list is stored', async (fleetStatus) => {
      const wb = await sleepingWorkbench(fleetStatus);
      const before = changesReads();
      const res = await call('GET', `/workbenches/${wb.id}/changes`);
      expect(res.body.data.snapshotAt).toBeUndefined();
      expect(changesReads()).toBe(before + 1);
    });

    it('answers an archived session from the stored list', async () => {
      const wb = await sleepingWorkbench();
      await updateWorkbench(wb.id, { archivedAt: new Date(), sandboxState: 'deleted' });
      await expectStoredWithoutTouchingTheBox(wb);
    });

    it('refuses an archived session with no stored list', async () => {
      const wb = await sleepingWorkbench();
      await updateWorkbench(wb.id, { archivedAt: new Date(), sandboxState: 'deleted' });
      store.objects.delete(changesSnapshotKey(wb));
      const res = await call('GET', `/workbenches/${wb.id}/changes`);
      expect([res.status, res.body.code]).toEqual([409, 'not_ready']);
    });

    it('does not upload an unchanged list again, and uploads a changed one', async () => {
      const wb = await sleepingWorkbench();
      wakeUp();
      const put = vi.spyOn(store, 'put');
      const snapshotPuts = () => put.mock.calls.filter(([key]) => key === changesSnapshotKey(wb)).length;
      await call('GET', `/workbenches/${wb.id}/changes`);
      await call('GET', `/workbenches/${wb.id}/changes`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(snapshotPuts()).toBe(0);
      scriptedFleet((script) => (isChangesRead(script) ? changesReply('src/b.ts', 7) : null));
      await call('GET', `/workbenches/${wb.id}/changes`);
      await vi.waitFor(() => expect(snapshotPuts()).toBe(1));
      expect(storedSnapshot(wb).changes.files).toEqual([{ path: 'src/b.ts', status: 'modified', added: 7, removed: 0, binary: false }]);
    });

    it('answers a live read even when storing the list fails', async () => {
      const wb = await sleepingWorkbench();
      wakeUp();
      vi.spyOn(store, 'put').mockRejectedValue(new Error('storage down'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      scriptedFleet((script) => (isChangesRead(script) ? changesReply('src/c.ts', 2) : null));
      const res = await call('GET', `/workbenches/${wb.id}/changes`);
      expect(res.status).toBe(200);
      expect(res.body.data.files[0].path).toBe('src/c.ts');
      await vi.waitFor(() => expect(warn.mock.calls.some(([msg]) => String(msg).includes('changes snapshot'))).toBe(true));
    });

    it('deletes the stored list with the session', async () => {
      const wb = await sleepingWorkbench();
      expect((await call('DELETE', `/workbenches/${wb.id}`)).status).toBe(200);
      expect(storedSnapshot(wb)).toBeNull();
    });
  });

  describe('the diff, files and file of a sleeping box', () => {
    const MB = 'a'.repeat(40);
    const HEAD = 'b'.repeat(40);
    const PATCH_A = 'diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
    const PATCH_IMG = 'diff --git a/img.png b/img.png\nnew file mode 100644\nindex 0..3\nGIT binary patch\nliteral 3\nKcmZ\n\nliteral 0\n';
    const fileOf = (path: string) => ({ path, status: 'modified' as const, added: 1, removed: 1, binary: false });
    const listOf = (uncommitted: string[], committed: string[]) => ({
      files: [...uncommitted, ...committed].map(fileOf),
      uncommitted: uncommitted.map(fileOf),
      committed: committed.map(fileOf),
      uncommittedStats: { added: uncommitted.length, removed: uncommitted.length, files: uncommitted.length },
      committedStats: { added: committed.length, removed: committed.length, files: committed.length },
      base: MB,
      headSha: HEAD,
    });
    let store: ReturnType<typeof memoryWorkObjectStore>;
    const touches = () => ({ scripts: fleet.scripts.length, resumes: fleet.resumes });

    /** A ready session whose box sleeps, with `copy` stored for it. */
    async function asleepWith(copy: Partial<StoredCopy> | null = {}, extra: Record<string, unknown> = {}): Promise<Loose> {
      const wb = await createSandboxWorkbench();
      if (Object.keys(extra).length) await updateWorkbench(wb.id, extra);
      const row = (await getWorkbench(wb.id))!;
      if (copy) {
        await storeChangesCopy(store, { workspaceId: row.workspaceId, id: row.id, sandboxId: row.sandboxId! }, {
          changes: listOf(['src/a.ts', 'img.png'], []),
          patch: PATCH_A + PATCH_IMG,
          patchUncommitted: PATCH_A + PATCH_IMG,
          patchCommitted: '',
          files: ['README.md', 'src/a.ts', 'img.png'],
          contents: {
            'src/a.ts': 'new\n',
            'img.png': Buffer.from([0x89, 0, 1]),
            'big.bin': { size: 5 * 1024 * 1024 },
            'mid.bin': { size: 2 * 1024 * 1024 },
          },
          ...copy,
        });
      }
      fleet.sandboxStatus = 'suspended';
      resetSandboxStatusCacheForTests();
      resetChangesStoreForTests();
      resetChangesStoredForTests();
      return wb;
    }

    beforeEach(() => {
      resetChangesSnapshotsForTests();
      resetSandboxStatusCacheForTests();
      resetChangesStoreForTests();
      resetChangesStoredForTests();
      resetChangesGithubForTests();
      store = memoryWorkObjectStore();
      setWorkObjectStoreForTests(store);
    });

    it('answers the diff from the stored copy and never touches the box', async () => {
      const wb = await asleepWith();
      const before = touches();
      const res = await call('GET', `/workbenches/${wb.id}/diff`);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ source: 'stored', snapshotAt: '2026-11-01T10:00:00.000Z' });
      expect(res.body.data.patch).toContain('+new');
      expect(res.body.data.patch).toContain('Binary files /dev/null and b/img.png differ');
      expect(res.body.data.patch).not.toContain('GIT binary patch');
      expect(touches()).toEqual(before);
    });

    it.each([
      ['one file', '?path=src/a.ts', (p: string) => expect(p).toBe(PATCH_A)],
      ['the uncommitted scope', '?scope=uncommitted', (p: string) => expect(p).toContain('src/a.ts')],
      ['the committed scope', '?scope=committed', (p: string) => expect(p).toBe('')],
    ])('answers %s from the stored copy', async (_name, query, check) => {
      const wb = await asleepWith();
      const before = touches();
      const res = await call('GET', `/workbenches/${wb.id}/diff${query}`);
      expect(res.status).toBe(200);
      check(res.body.data.patch);
      expect(touches()).toEqual(before);
    });

    it.each([
      ['nothing is stored', null, /no stored copy of this diff\./],
      ['the patch was too large to store', { tooLarge: ['patch'] as const }, /too large/],
    ])('refuses the diff with a way to wake the box when %s', async (_name, copy, words) => {
      const wb = await asleepWith(copy as Partial<StoredCopy> | null);
      const before = touches();
      const res = await call('GET', `/workbenches/${wb.id}/diff`);
      expect([res.status, res.body.code, (res.body as Loose).wake]).toEqual([409, 'snapshot_unavailable', true]);
      expect(res.body.error).toMatch(words);
      expect(res.body.error).toContain('Refresh from the sandbox');
      expect(touches()).toEqual(before);
    });

    it('wakes the box for live=1', async () => {
      const wb = await asleepWith(null);
      const before = fleet.scripts.length;
      const res = await call('GET', `/workbenches/${wb.id}/diff?live=1`);
      expect(res.status).toBe(200);
      expect(res.body.data.source).toBeUndefined();
      expect(fleet.scripts.length).toBe(before + 1);
    });

    it('reads a running box live even with a copy stored', async () => {
      const wb = await asleepWith();
      fleet.sandboxStatus = 'idle';
      resetSandboxStatusCacheForTests();
      const before = fleet.scripts.length;
      const res = await call('GET', `/workbenches/${wb.id}/diff`);
      expect(res.body.data.source).toBeUndefined();
      expect(fleet.scripts.length).toBe(before + 1);
    });

    describe('from GitHub', () => {
      const compare = () => vi.spyOn(githubService, 'compareCommits');
      /** A session whose work is all pushed, with only the list stored. */
      async function pushedAsleep(extra: Record<string, unknown> = { pushedHeadShas: [HEAD] }): Promise<Loose> {
        const wb = await asleepWith(null, extra);
        store.objects.set(changesSnapshotKey(wb), Buffer.from(JSON.stringify({
          version: 1, takenAt: '2026-11-01T09:00:00.000Z', changes: listOf([], ['src/a.ts', 'src/gone.ts', 'src/new.ts']),
        })));
        return wb;
      }

      it('builds the diff from GitHub when the work is all pushed', async () => {
        const spy = compare().mockResolvedValue({ files: [
          { filename: 'src/a.ts', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' },
          { filename: 'src/gone.ts', status: 'removed', patch: '@@ -1 +0,0 @@\n-x' },
          { filename: 'src/new.ts', previous_filename: 'src/old.ts', status: 'renamed', changes: 0 },
          { filename: 'logo.png', status: 'added', changes: 0 },
        ] });
        const wb = await pushedAsleep();
        const before = touches();
        const res = await call('GET', `/workbenches/${wb.id}/diff`);
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ source: 'github', mergeBase: MB, headSha: HEAD, snapshotAt: '2026-11-01T09:00:00.000Z' });
        expect(res.body.data.patch).toContain('diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n');
        expect(res.body.data.patch).toContain('diff --git a/src/gone.ts b/src/gone.ts\ndeleted file mode 100644\n--- a/src/gone.ts\n+++ /dev/null\n');
        expect(res.body.data.patch).toContain('rename from src/old.ts\nrename to src/new.ts\n');
        expect(res.body.data.patch).toContain('Binary files /dev/null and b/logo.png differ');
        expect(spy).toHaveBeenCalledWith('ws-a', 'acme', 'app', MB, HEAD);
        // One file, from the cached answer.
        const one = await call('GET', `/workbenches/${wb.id}/diff?path=src/a.ts`);
        expect(one.body.data.patch.match(/^diff --git /gm)).toHaveLength(1);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(touches()).toEqual(before);
      });

      it('answers the empty uncommitted scope without asking GitHub', async () => {
        const spy = compare();
        const wb = await pushedAsleep();
        const res = await call('GET', `/workbenches/${wb.id}/diff?scope=uncommitted`);
        expect(res.body.data).toMatchObject({ patch: '', source: 'github' });
        expect(spy).not.toHaveBeenCalled();
      });

      it.each([
        ['the head commit is not pushed', { pushedHeadShas: ['c'.repeat(40)] }, () => compare().mockResolvedValue({ files: [] })],
        ['GitHub rate-limits the read', { pushedHeadShas: [HEAD] }, () => compare().mockRejectedValue(new GitHubRateLimitError('rate limited', 60_000))],
        ['GitHub does not know the commits', { pushedHeadShas: [HEAD] }, () => compare().mockResolvedValue(null)],
      ])('refuses with a way to wake the box when %s', async (_name, extra, arrange) => {
        arrange();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const wb = await pushedAsleep(extra);
        const res = await call('GET', `/workbenches/${wb.id}/diff`);
        expect([res.status, res.body.code]).toEqual([409, 'snapshot_unavailable']);
      });

      const fullCompare = () => [
        { filename: 'src/a.ts', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new', changes: 2 },
        { filename: 'src/gone.ts', status: 'removed', patch: '@@ -1 +0,0 @@\n-x', changes: 1 },
        { filename: 'src/new.ts', previous_filename: 'src/old.ts', status: 'renamed', changes: 0 },
      ];
      const many = (n: number) => Array.from({ length: n }, (_, i) => ({ filename: `f${i}.ts`, status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b', changes: 2 }));

      it.each([
        ['GitHub listed its maximum of 300 files', () => many(300), ''],
        ['GitHub listed fewer files than the stored list', () => fullCompare().slice(0, 2), ''],
        ['GitHub left out a large patch', () => fullCompare().map((f) => (f.filename === 'src/a.ts' ? { ...f, patch: undefined } : f)), ''],
        ['GitHub left out the patch of the file asked for', () => fullCompare().map((f) => (f.filename === 'src/a.ts' ? { ...f, patch: undefined } : f)), '?path=src/a.ts'],
        ['GitHub cut its list before the file asked for', () => many(300), '?path=src/a.ts'],
      ])('refuses with a way to wake the box, never part of the diff, when %s', async (_name, files, query) => {
        compare().mockResolvedValue({ files: files() as never });
        const wb = await pushedAsleep();
        const res = await call('GET', `/workbenches/${wb.id}/diff${query}`);
        expect([res.status, res.body.code, (res.body as Loose).wake]).toEqual([409, 'snapshot_unavailable', true]);
      });

      it.each([
        ['a file GitHub listed in full from a cut list', [...many(299), fullCompare()[0]], '?path=src/a.ts', /\+new/],
        ['a binary file, which has no patch and no line changes', [...fullCompare(), { filename: 'logo.png', status: 'modified', changes: 0 }], '', /Binary files a\/logo\.png and b\/logo\.png differ/],
      ])('answers %s', async (_name, files, query, pattern) => {
        compare().mockResolvedValue({ files: files as never });
        const wb = await pushedAsleep();
        const res = await call('GET', `/workbenches/${wb.id}/diff${query}`);
        expect(res.status).toBe(200);
        expect(res.body.data.patch).toMatch(pattern);
      });

      it('does not use GitHub when work is uncommitted', async () => {
        const spy = compare();
        const wb = await asleepWith(null, { pushedHeadShas: [HEAD] });
        store.objects.set(changesSnapshotKey(wb), Buffer.from(JSON.stringify({
          version: 1, takenAt: '2026-11-01T09:00:00.000Z', changes: listOf(['src/a.ts'], []),
        })));
        const res = await call('GET', `/workbenches/${wb.id}/diff`);
        expect(res.status).toBe(409);
        expect(spy).not.toHaveBeenCalled();
      });
    });

    it('answers the file list from the stored copy, and refuses with none', async () => {
      const wb = await asleepWith();
      const none = await asleepWith(null);
      const before = touches();
      const res = await call('GET', `/workbenches/${wb.id}/files`);
      expect(res.body.data).toEqual({ paths: ['README.md', 'src/a.ts', 'img.png'], snapshotAt: '2026-11-01T10:00:00.000Z', source: 'stored' });
      const refused = await call('GET', `/workbenches/${none.id}/files`);
      expect([refused.status, refused.body.code]).toEqual([409, 'snapshot_unavailable']);
      expect(touches()).toEqual(before);
    });

    it.each([
      ['a changed file', 'src/a.ts', 200, { content: 'new\n', binary: false, source: 'stored' }],
      ['a changed binary file', 'img.png', 200, { content: Buffer.from([0x89, 0, 1]).toString('base64'), binary: true, source: 'stored' }],
      ['a deleted or unknown file', 'nope.ts', 404, undefined],
      ['a changed file too large to open', 'big.bin', 413, undefined],
      ['a changed file whose content was not stored', 'mid.bin', 409, undefined],
    ])('answers %s from the stored copy', async (_name, path, status, data) => {
      const wb = await asleepWith();
      const before = touches();
      const res = await call('GET', `/workbenches/${wb.id}/file?path=${encodeURIComponent(path)}`);
      expect(res.status).toBe(status);
      if (data) expect(res.body.data).toMatchObject(data);
      expect(touches()).toEqual(before);
    });

    it('reads a file the session did not change from GitHub at the merge base', async () => {
      const spy = vi.spyOn(githubService, 'getFileContent').mockResolvedValue({ content: '# hi\n', size: 5, bytes: Buffer.from('# hi\n') });
      const wb = await asleepWith();
      const before = touches();
      const res = await call('GET', `/workbenches/${wb.id}/file?path=README.md`);
      expect(res.body.data).toMatchObject({ content: '# hi\n', binary: false, source: 'github', ref: MB });
      expect(spy).toHaveBeenCalledWith('ws-a', 'acme', 'app', 'README.md', MB, 1024 * 1024);
      await call('GET', `/workbenches/${wb.id}/file?path=README.md`);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(touches()).toEqual(before);
    });

    it('refuses an unchanged file when GitHub rate-limits the read', async () => {
      vi.spyOn(githubService, 'getFileContent').mockRejectedValue(new GitHubRateLimitError('rate limited', 60_000));
      const wb = await asleepWith();
      const res = await call('GET', `/workbenches/${wb.id}/file?path=README.md`);
      expect([res.status, res.body.code]).toEqual([409, 'snapshot_unavailable']);
    });

    it('answers the script config with the one last read from the box', async () => {
      const wb = await asleepWith();
      fleet.sandboxStatus = 'idle';
      resetSandboxStatusCacheForTests();
      const live = await call('GET', `/workbenches/${wb.id}/config`);
      expect(live.status).toBe(200);
      await vi.waitFor(() => expect(store.objects.has(`ws-a/${wb.id}/changes/config.json`)).toBe(true));
      fleet.sandboxStatus = 'suspended';
      resetSandboxStatusCacheForTests();
      const before = touches();
      const stored = await call('GET', `/workbenches/${wb.id}/config`);
      expect(stored.body.data).toEqual(live.body.data);
      expect(touches()).toEqual(before);
      // Nothing stored: no scripts yet, and the box is neither woken nor refused.
      const none = await asleepWith(null);
      const beforeNone = touches();
      const empty = await call('GET', `/workbenches/${none.id}/config`);
      expect([empty.status, empty.body.data?.run]).toEqual([200, []]);
      expect(touches()).toEqual(beforeNone);
    });

    it('gives the preview sync the stored patch with its binary bodies, marked as stored', async () => {
      const wb = await asleepWith();
      const before = touches();
      const res = await call('GET', `/workbenches/${wb.id}/patch`);
      expect(res.body.data).toEqual({ base: MB, patch: PATCH_A + PATCH_IMG, source: 'stored', snapshotAt: '2026-11-01T10:00:00.000Z' });
      expect(touches()).toEqual(before);
    });

    it('answers the changes with an etag, and 304 when it did not move', async () => {
      const wb = await asleepWith();
      const res = await fetch(`${base}/workbenches/${wb.id}/changes`, { headers: { 'x-user': 'owner-a' } });
      const body = (await res.json()) as Json['body'];
      expect(body.data).toMatchObject({ source: 'stored', storedReason: 'asleep', patch: { available: true }, fileList: { available: true } });
      const etag = res.headers.get('etag');
      expect(etag).toMatch(/^"[0-9a-f]{24}"$/);
      const again = await fetch(`${base}/workbenches/${wb.id}/changes`, { headers: { 'x-user': 'owner-a', 'if-none-match': etag! } });
      expect(again.status).toBe(304);
      const other = await fetch(`${base}/workbenches/${wb.id}/changes`, { headers: { 'x-user': 'owner-a', 'if-none-match': '"nope"' } });
      expect(other.status).toBe(200);
    });

    it.each([
      ['the session is archived', (id: string) => updateWorkbench(id, { archivedAt: new Date(), sandboxState: 'deleted' }), { storedReason: 'archived' }],
      ['the box was replaced after the copy', (id: string) => updateWorkbench(id, { sandboxId: 'box-new' }), { stale: 'sandbox_replaced' }],
    ])('does not answer 304 for the same copy when %s', async (_name, change, expected) => {
      const wb = await asleepWith();
      const first = await fetch(`${base}/workbenches/${wb.id}/changes`, { headers: { 'x-user': 'owner-a' } });
      const etag = first.headers.get('etag')!;
      const copyEtag = ((await first.json()) as Json['body']).data.etag;
      await change(wb.id);
      resetSandboxStatusCacheForTests();
      const again = await fetch(`${base}/workbenches/${wb.id}/changes`, { headers: { 'x-user': 'owner-a', 'if-none-match': etag } });
      expect(again.status).toBe(200);
      const body = (await again.json()) as Json['body'];
      expect(body.data).toMatchObject({ etag: copyEtag, ...expected });
      expect(again.headers.get('etag')).not.toBe(etag);
    });

    describe('when the fleet does not answer', () => {
      const fleetDown = () => {
        fleet.getSandbox = async () => { throw new Error('fleet down'); };
        resetSandboxStatusCacheForTests();
      };

      it.each([
        ['the diff', (id: string) => `/workbenches/${id}/diff`],
        ['the file list', (id: string) => `/workbenches/${id}/files`],
        ['a file', (id: string) => `/workbenches/${id}/file?path=src/a.ts`],
        ['the script config', (id: string) => `/workbenches/${id}/config`],
        ['the preview patch', (id: string) => `/workbenches/${id}/patch`],
      ])('reads %s from the box when nothing is stored, as before', async (_name, path) => {
        const wb = await asleepWith(null);
        fleetDown();
        const before = fleet.scripts.length;
        const res = await call('GET', path(wb.id));
        expect(res.body.code).not.toBe('snapshot_unavailable');
        // The fake box answers some reads with output they cannot parse; what matters is that the box was read.
        expect(fleet.scripts.length).toBeGreaterThan(before);
      });

      it('reads the preview patch from the box even with a copy stored, because the box may run', async () => {
        const wb = await asleepWith();
        fleetDown();
        const before = fleet.scripts.length;
        const res = await call('GET', `/workbenches/${wb.id}/patch`);
        expect(res.body.data?.source).toBeUndefined();
        expect(fleet.scripts.length).toBe(before + 1);
      });

      it('asks the fleet again a second later rather than reuse its failure for ten seconds', async () => {
        const wb = await asleepWith();
        let reads = 0;
        fleet.getSandbox = async () => { reads++; throw new Error('fleet down'); };
        resetSandboxStatusCacheForTests();
        await call('GET', `/workbenches/${wb.id}/diff`);
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        await call('GET', `/workbenches/${wb.id}/diff`);
        expect(reads).toBe(2);
      });
    });

    it.each([
      ['the diff', (id: string) => `/workbenches/${id}/diff`],
      ['the file list', (id: string) => `/workbenches/${id}/files`],
      ['a file', (id: string) => `/workbenches/${id}/file?path=src/a.ts`],
      ['the script config', (id: string) => `/workbenches/${id}/config`],
    ])('answers %s of a starting session with not_ready, as before', async (_name, path) => {
      const wb = await asleepWith(null, { status: 'provisioning', sandboxState: 'creating' });
      const res = await call('GET', path(wb.id));
      expect([res.status, res.body.code]).toEqual([409, 'not_ready']);
    });

    describe('a box the fleet no longer runs', () => {
      const gone = () => {
        fleet.getSandbox = async (id: string) => ({ sandbox: { id, status: 'idle', goldenStale: false }, terminal: true }) as never;
        resetSandboxStatusCacheForTests();
      };

      it.each([
        ['with a copy stored', {}, 200],
        ['with nothing stored', null, undefined],
      ] as const)('starts its replacement on a read %s', async (_name, copy, status) => {
        const recover = vi.spyOn(recovery, 'recoverLostSandbox').mockResolvedValue(undefined);
        const wb = await asleepWith(copy);
        gone();
        const res = await call('GET', `/workbenches/${wb.id}/diff`);
        if (status) expect(res.status).toBe(status);
        expect(res.body.code).not.toBe('snapshot_unavailable');
        await vi.waitFor(() => expect(recover).toHaveBeenCalled());
        expect(recover.mock.calls[0][0]).toMatchObject({ id: wb.id });
      });

      it('does not start a second replacement when the row already says lost', async () => {
        const recover = vi.spyOn(recovery, 'recoverLostSandbox').mockResolvedValue(undefined);
        const wb = await asleepWith({}, { sandboxState: 'lost' });
        const res = await call('GET', `/workbenches/${wb.id}/diff`);
        expect(res.status).toBe(200);
        expect(recover).not.toHaveBeenCalled();
      });
    });

    describe('a file the session deleted, with no stored file list', () => {
      const changes = {
        ...listOf([], ['src/a.ts']),
        files: [
          fileOf('src/a.ts'),
          { path: 'src/gone.ts', status: 'deleted' as const, added: 0, removed: 1, binary: false },
          { path: 'src/new.ts', oldPath: 'src/old.ts', status: 'renamed' as const, added: 0, removed: 0, binary: false },
        ],
      };

      it.each([
        ['a deleted file', 'src/gone.ts', 404],
        ['the old path of a renamed file', 'src/old.ts', 404],
        ['an unchanged file', 'README.md', 200],
      ])('answers %s without serving the merge base as now', async (_name, path, status) => {
        const spy = vi.spyOn(githubService, 'getFileContent').mockResolvedValue({ content: 'base\n', size: 5, bytes: Buffer.from('base\n') });
        const wb = await asleepWith({ changes, files: undefined, contents: { 'src/a.ts': 'new\n', 'src/new.ts': 'moved\n' } });
        const res = await call('GET', `/workbenches/${wb.id}/file?path=${encodeURIComponent(path)}`);
        expect(res.status).toBe(status);
        expect(spy).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
        if (status === 200) expect(res.body.data).toMatchObject({ source: 'github', ref: MB });
      });

      it('refuses with a way to wake the box when the changes list cannot be read', async () => {
        const spy = vi.spyOn(githubService, 'getFileContent');
        const wb = await asleepWith({ changes, files: undefined, contents: { 'src/a.ts': 'new\n' } });
        for (const key of [...store.objects.keys()]) if (key.endsWith('/lists.json')) store.objects.delete(key);
        resetChangesStoreForTests();
        const res = await call('GET', `/workbenches/${wb.id}/file?path=src/gone.ts`);
        expect([res.status, res.body.code, (res.body as Loose).wake]).toEqual([409, 'snapshot_unavailable', true]);
        expect(spy).not.toHaveBeenCalled();
      });
    });

    it('answers an archived session from its stored copy', async () => {
      const wb = await asleepWith();
      await updateWorkbench(wb.id, { archivedAt: new Date(), sandboxState: 'deleted' });
      const res = await call('GET', `/workbenches/${wb.id}/diff?path=src/a.ts`);
      expect(res.body.data).toMatchObject({ patch: PATCH_A, source: 'stored' });
    });
  });

  describe('a local workbench', () => {
    it('claims a restored session for another computer and records a transcript note', async () => {
      const wb = await createLocalWorkbench();
      const chatId = await chatIdOf(wb.id);
      expect((await call('POST', `/workbenches/${wb.id}/archive`)).status).toBe(200);
      const moved = await call('PATCH', `/workbenches/${wb.id}`, {
        deviceId: 'dev-2', localPath: '/managed/repo/lisbon',
      });
      expect(moved.body.data).toMatchObject({ deviceId: 'dev-2', localPath: '/managed/repo/lisbon' });
      expect((await call('POST', `/workbenches/${wb.id}/restore`)).body.data).toMatchObject({
        status: 'ready', deviceId: 'dev-2', localPath: '/managed/repo/lisbon',
      });
      const events = (await call('GET', `/workbenches/chats/${chatId}/events`)).body.data.events;
      expect(events.at(-1).event).toMatchObject({ type: 'system', subtype: 'local_session_moved',
        text: 'Moved to this computer. Commits that were not pushed from the other computer are not here.' });
    });

    it('is ready at once and never touches the fleet', async () => {
      const wb = await createLocalWorkbench();
      expect(wb).toMatchObject({ runtime: 'local', status: 'ready', sandboxId: null, sandboxState: 'none', deviceId: 'dev-1', localPath: '/tmp/wt' });
      expect(fleet.created).toEqual([]);
    });

    it.each([
      ['GET', (id: string) => `/workbenches/${id}/changes`],
      ['GET', (id: string) => `/workbenches/${id}/config`],
      ['POST', (id: string) => `/workbenches/${id}/config/detected`],
      ['GET', (id: string) => `/workbenches/${id}/diff`],
      ['GET', (id: string) => `/workbenches/${id}/file?path=a`],
      ['GET', (id: string) => `/workbenches/${id}/files`],
      ['POST', (id: string) => `/workbenches/${id}/scripts/run`],
      ['POST', (id: string) => `/workbenches/${id}/scripts/run/stop`],
      ['POST', (id: string) => `/workbenches/${id}/actions/fix_checks`],
      ['GET', (id: string) => `/workbenches/${id}/ports/3000/`],
    ] as const)('answers 409 local_runtime for %s %s', async (method, path) => {
      const wb = await createLocalWorkbench();
      const res = await call(method, path(wb.id));
      expect([res.status, res.body.code]).toEqual([409, 'local_runtime']);
      expect(fleet.scripts).toEqual([]);
    });

    it.each(['messages', 'cancel', 'checkpoints/1/restore'])('answers 409 local_runtime for chat %s', async (suffix) => {
      const wb = await createLocalWorkbench();
      const res = await call('POST', `/workbenches/chats/${await chatIdOf(wb.id)}/${suffix}`, { text: 'hi' });
      expect([res.status, res.body.code]).toEqual([409, 'local_runtime']);
    });

    it('stores uploaded events once and reports the chat state', async () => {
      const wb = await createLocalWorkbench();
      const chatId = await chatIdOf(wb.id);
      const events = [1, 2].map((seq) => ({ chatId, seq, turn: 1, event: { seq, type: seq === 1 ? 'user' : 'assistant' } }));
      expect((await call('POST', `/workbenches/chats/${chatId}/local-events`, { events })).body.data).toEqual({ stored: 2 });
      expect((await call('POST', `/workbenches/chats/${chatId}/local-events`, { events })).body.data).toEqual({ stored: 0 });
      expect((await call('GET', `/workbenches/chats/${chatId}/events?after=1`)).body.data.events.map((e: Loose) => e.seq)).toEqual([2]);

      const state = await call('PATCH', `/workbenches/chats/${chatId}/local`, { status: 'running', agentSessionId: 'local-sess' });
      expect(state.body.data).toMatchObject({ status: 'running', agentSessionId: 'local-sess' });
    });

    it.each([
      ['U+0000', 'binary\u0000output'],
      ['a lone surrogate', 'half \uD83D emoji'],
    ])('stores an uploaded event that carries %s', async (_name, text) => {
      const wb = await createLocalWorkbench();
      const chatId = await chatIdOf(wb.id);
      const events = [{ chatId, seq: 1, turn: 1, event: { seq: 1, type: 'user', text } }];
      const res = await call('POST', `/workbenches/chats/${chatId}/local-events`, { events });
      expect([res.status, res.body.data]).toEqual([200, { stored: 1 }]);
      const stored = (await call('GET', `/workbenches/chats/${chatId}/events?after=0`)).body.data.events;
      expect(stored[0].event.text).toContain('�');
    });

    it.each([
      ['running', 'idle'],
      ['error', 'error'],
    ])('closing a local chat that is %s leaves it %s', async (before, after) => {
      const wb = await createLocalWorkbench();
      const chatId = await chatIdOf(wb.id);
      await call('PATCH', `/workbenches/chats/${chatId}/local`, { status: before });
      expect((await call('DELETE', `/workbenches/chats/${chatId}`)).status).toBe(200);
      expect((await getChat(chatId))?.status).toBe(after);
    });

    it('pages a local chat backwards from the newest event, by whole turns', async () => {
      const wb = await createLocalWorkbench();
      const chatId = await chatIdOf(wb.id);
      const events = [1, 2, 3, 4, 5].map((seq) => ({ chatId, seq, turn: seq <= 2 ? 1 : 2, event: { seq, type: 'assistant' } }));
      await call('POST', `/workbenches/chats/${chatId}/local-events`, { events });

      const latest = (await call('GET', `/workbenches/chats/${chatId}/events?before=latest&limit=2`)).body.data;
      expect(latest.events.map((e: Loose) => e.seq)).toEqual([3, 4, 5]);
      expect(latest).toMatchObject({ cursor: 5, oldestSeq: 3, hasOlder: true });

      const older = (await call('GET', `/workbenches/chats/${chatId}/events?before=3&limit=2`)).body.data;
      expect(older.events.map((e: Loose) => e.seq)).toEqual([1, 2]);
      expect(older).toMatchObject({ cursor: 2, oldestSeq: 1, hasOlder: false });

      // The forward mode carries no paging fields, which is how an older client keeps working.
      expect((await call('GET', `/workbenches/chats/${chatId}/events?after=0`)).body.data).not.toHaveProperty('hasOlder');
    });

    it('skips replaced stream deltas in an older page, but not in the newest page', async () => {
      const wb = await createLocalWorkbench();
      const chatId = await chatIdOf(wb.id);
      const types = ['user', 'stream_event', 'stream_event', 'assistant', 'user', 'stream_event', 'stream_event', 'assistant'];
      const events = types.map((type, i) => ({ chatId, seq: i + 1, turn: i < 4 ? 1 : 2, event: { seq: i + 1, type } }));
      await call('POST', `/workbenches/chats/${chatId}/local-events`, { events });

      const latest = (await call('GET', `/workbenches/chats/${chatId}/events?before=latest&limit=2`)).body.data;
      expect(latest.events.map((e: Loose) => e.seq)).toEqual([5, 6, 7, 8]);

      const older = (await call('GET', `/workbenches/chats/${chatId}/events?before=5&limit=2`)).body.data;
      expect(older.events.map((e: Loose) => e.seq)).toEqual([1, 4]);
      expect(older).toMatchObject({ cursor: 4, oldestSeq: 1, hasOlder: false });
    });

    it.each([
      ['no ceiling extends to the turn start', '', [2, 3, 4, 5, 6]],
      ['a ceiling equal to the limit cuts the turn', '&ceiling=2', [5, 6]],
      ['a ceiling below the limit reads as the limit', '&ceiling=1', [5, 6]],
      ['a ceiling inside the turn cuts at the ceiling', '&ceiling=3', [4, 5, 6]],
      ['a ceiling past the turn start stops at the turn', '&ceiling=50', [2, 3, 4, 5, 6]],
      ['an invalid ceiling is ignored', '&ceiling=abc', [2, 3, 4, 5, 6]],
      ['a zero ceiling is ignored', '&ceiling=0', [2, 3, 4, 5, 6]],
    ])('bounds a backward page: %s', async (_name, query, seqs) => {
      const wb = await createLocalWorkbench();
      const chatId = await chatIdOf(wb.id);
      const events = [1, 2, 3, 4, 5, 6].map((seq) => ({ chatId, seq, turn: seq === 1 ? 1 : 2, event: { seq, type: 'assistant' } }));
      await call('POST', `/workbenches/chats/${chatId}/local-events`, { events });
      const page = (await call('GET', `/workbenches/chats/${chatId}/events?before=latest&limit=2${query}`)).body.data;
      expect(page.events.map((e: Loose) => e.seq)).toEqual(seqs);
      expect(page).toMatchObject({ cursor: 6, oldestSeq: seqs[0], hasOlder: true });
    });

    it.each(['before=0', 'before=-1', 'before=1.5', 'before=newest', 'before=latest&after=2'])(
      'refuses the events query %s',
      async (query) => {
        const wb = await createLocalWorkbench();
        expect((await call('GET', `/workbenches/chats/${await chatIdOf(wb.id)}/events?${query}`)).status).toBe(400);
      },
    );

    it.each([
      [{ events: 'no' }],
      [{ events: [{ seq: 0, turn: 1, event: { type: 'x' } }] }],
      [{ events: [{ seq: 1, turn: -1, event: { type: 'x' } }] }],
      [{ events: [{ seq: 1, turn: 1, event: 'x' }] }],
      [{ events: [{ seq: 1.5, turn: 1, event: { type: 'x' } }] }],
      [{ events: [{ seq: 1, turn: 1, event: {} }] }],
    ])('refuses the upload %j', async (body) => {
      const wb = await createLocalWorkbench();
      expect((await call('POST', `/workbenches/chats/${await chatIdOf(wb.id)}/local-events`, body)).status).toBe(400);
    });

    it('refuses a bad local chat status', async () => {
      const wb = await createLocalWorkbench();
      expect((await call('PATCH', `/workbenches/chats/${await chatIdOf(wb.id)}/local`, { status: 'sleeping' })).status).toBe(400);
    });

    it.each([
      ['POST', 'local-events', { events: [] }],
      ['PATCH', 'local', { status: 'idle' }],
    ])('refuses %s %s for a sandbox workbench', async (method, suffix, body) => {
      const wb = await createSandboxWorkbench();
      const res = await call(method, `/workbenches/chats/${await chatIdOf(wb.id)}/${suffix}`, body);
      expect([res.status, res.body.code]).toEqual([409, 'sandbox_runtime']);
    });
  });

  describe('a host asking for a workbench box\'s credentials back', () => {
    it.each([
      ['the host it was created on', 'host-1', (id: string) => `${sandboxIdFor(id)}`, { ok: true }],
      ['another host', 'host-2', (id: string) => `${sandboxIdFor(id)}`, { ok: false, reason: 'wrong_host' }],
      ['an unknown box', 'host-1', () => 'talyn-wb-nope', { ok: false, reason: 'unknown_run' }],
    ])('answers %s', async (_name, host, runId, expected) => {
      const wb = await createSandboxWorkbench({ agent: 'codex' });
      const result = await resolveRunCredentials(host, runId(wb.id));
      expect(result).toMatchObject(expected);
      if (result.ok) {
        expect(result.credentials).toEqual({ githubToken: 'gh-token', anthropicKey: 'sk-ant-oat-claude', openaiKey: 'oa-codex', repo: 'acme/app', policy: { credentials: { google: 'none' } } });
      }
    });

    it('refuses after the archive completes, and when the subscription has gone', async () => {
      const wb = await createSandboxWorkbench();
      creds = {};
      expect(await resolveRunCredentials('host-1', `${sandboxIdFor(wb.id)}`)).toEqual({ ok: false, reason: 'credentials_unavailable' });
      creds = { claudeToken: 'sk-ant-oat-claude' };
      await call('POST', `/workbenches/${wb.id}/archive`);
      await settleArchivesForTests();
      expect(await resolveRunCredentials('host-1', `${sandboxIdFor(wb.id)}`)).toEqual({ ok: false, reason: 'run_not_live' });
    });
  });
  describe('the display title', () => {
    const titleOf = async (id: string) => (await getWorkbench(id))?.title ?? null;

    it('names a sandbox session from its first message beside the first turn, and keeps the branch', async () => {
      scriptedFleet((script) => (isTitleScript(script) ? { stdout: '"Explain the Merge Queue."\n' } : null));
      const wb = await createSandboxWorkbench({ prompt: 'explain how the merge queue works' });
      await vi.waitFor(async () => expect(await titleOf(wb.id)).toBe('Explain the Merge Queue'), { timeout: 5000 });
      const row = (await getWorkbench(wb.id))!;
      expect([row.name, row.branch]).toEqual([wb.name, wb.branch]);
      const title = fleet.execs.find((e) => isTitleScript(e.script))!;
      expect(title.script.startsWith('claude -p --output-format text --model haiku')).toBe(true);
      expect(title.req.cwd).toBe('/tmp');
      expect(fleet.execs.filter((e) => isTitleScript(e.script))).toHaveLength(1);
      const updates = emitted.filter((e) => e.type === 'workbench:updated') as Array<{ payload: { workbench: Loose } }>;
      expect(updates.some((e) => e.payload.workbench.title === 'Explain the Merge Queue')).toBe(true);
      // The turn ran as normal.
      await idle(await chatIdOf(wb.id));
      expect((await getChat(await chatIdOf(wb.id)))?.status).toBe('idle');
    });

    it('keeps the name, and still runs the turn, when the title call fails', async () => {
      scriptedFleet((script) => (isTitleScript(script) ? { exitCode: 1, stderr: 'usage limit' } : null));
      const wb = await createSandboxWorkbench({ prompt: 'explain how the merge queue works' });
      const chatId = await chatIdOf(wb.id);
      await vi.waitFor(() => expect(fleet.execs.some((e) => isTitleScript(e.script))).toBe(true), { timeout: 5000 });
      await idle(chatId);
      expect(await getChat(chatId)).toMatchObject({ status: 'idle', turnCount: 1 });
      expect(await titleOf(wb.id)).toBeNull();
    });

    it('applies a generated title only while the session has none', async () => {
      const wb = await createLocalWorkbench();
      const first = await call('PATCH', `/workbenches/${wb.id}`, { generatedTitle: '"Fix login."' });
      expect(first.body.data).toMatchObject({ title: 'Fix login', name: wb.name, branch: wb.branch });
      const second = await call('PATCH', `/workbenches/${wb.id}`, { generatedTitle: 'Something else' });
      expect(second.body.data.title).toBe('Fix login');
    });

    it('never lets a generated title replace a rename', async () => {
      const wb = await createLocalWorkbench();
      await call('PATCH', `/workbenches/${wb.id}`, { name: 'my-name' });
      const res = await call('PATCH', `/workbenches/${wb.id}`, { generatedTitle: 'Fix login' });
      expect(res.body.data).toMatchObject({ name: 'my-name', title: 'my-name', branch: wb.branch });
    });

    it('takes a title a person sets, and clears it with null', async () => {
      const wb = await createLocalWorkbench();
      const set = await call('PATCH', `/workbenches/${wb.id}`, { title: '  My   own  title ' });
      expect(set.body.data.title).toBe('My own title');
      expect((await call('PATCH', `/workbenches/${wb.id}`, { generatedTitle: 'Fix login' })).body.data.title).toBe('My own title');
      expect((await call('PATCH', `/workbenches/${wb.id}`, { title: null })).body.data.title).toBeNull();
    });

    it.each([
      [{ title: 42 }],
      [{ title: 'x'.repeat(101) }],
    ])('refuses the title patch %j', async (patch) => {
      const wb = await createLocalWorkbench();
      expect((await call('PATCH', `/workbenches/${wb.id}`, patch)).status).toBe(400);
    });

    it('ignores a generated title that is junk', async () => {
      const wb = await createLocalWorkbench();
      const res = await call('PATCH', `/workbenches/${wb.id}`, { generatedTitle: 'line one\nline two' });
      expect(res.status).toBe(200);
      expect(res.body.data.title).toBeNull();
    });
  });
});
