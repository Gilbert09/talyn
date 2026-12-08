import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { buildBlocks } from '@talyn/shared';
import { createTestDb, seedUser } from './helpers/testDb.js';
import { pullRequests, repositories, workbenchChats, workbenchEvents, workbenches, workspaces } from '../db/schema.js';
import { GitHubApiError, githubService, type GitHubRepo } from '../services/github.js';
import { resetRepoDefaultBranchCache } from '../services/repoDefaultBranch.js';
import { getWorkbench } from '../services/workbenches/store.js';
import { baseBranchNote, linkedPrBaseQuery, reconcileBaseBranch } from '../services/workbenches/baseBranch.js';

type Pr = { state: string; baseBranch?: string };
type BranchAnswer = 'exists' | 'missing' | 'http502' | 'network' | 'rate403';
type RepoAnswer = { defaultBranch: string } | 'unreadable';

interface Scenario {
  name: string;
  stored: string;
  branch?: string;
  pr?: Pr;
  branchAnswer?: BranchAnswer;
  repo?: RepoAnswer;
  expected: string;
  checksGithub: boolean;
  note?: string;
}

const scenarios: Scenario[] = [
  {
    name: 'an open PR that GitHub retargeted',
    stored: 'tom/parent', pr: { state: 'open', baseBranch: 'main' },
    expected: 'main', checksGithub: false,
    note: baseBranchNote('tom/parent', 'main', 'pull_request'),
  },
  {
    name: 'an open PR retargeted to another stacked branch',
    stored: 'tom/parent', pr: { state: 'open', baseBranch: 'tom/grandparent' },
    expected: 'tom/grandparent', checksGithub: false,
  },
  {
    name: 'an open PR whose base matches',
    stored: 'tom/parent', pr: { state: 'open', baseBranch: 'tom/parent' },
    expected: 'tom/parent', checksGithub: false,
  },
  {
    name: 'an open PR with no known base and a deleted stored base',
    stored: 'tom/parent', pr: { state: 'open' }, branchAnswer: 'missing', repo: { defaultBranch: 'master' },
    expected: 'master', checksGithub: true,
  },
  {
    name: 'a merged PR whose base was deleted',
    stored: 'tom/parent', pr: { state: 'merged', baseBranch: 'tom/parent' }, branchAnswer: 'missing', repo: { defaultBranch: 'main' },
    expected: 'main', checksGithub: true,
  },
  {
    name: 'no PR and a deleted base',
    stored: 'tom/parent', branchAnswer: 'missing', repo: { defaultBranch: 'master' },
    expected: 'master', checksGithub: true,
    note: baseBranchNote('tom/parent', 'master', 'default_branch'),
  },
  {
    name: 'no PR and a base that exists',
    stored: 'tom/parent', branchAnswer: 'exists',
    expected: 'tom/parent', checksGithub: true,
  },
  {
    name: 'a GitHub 5xx',
    stored: 'tom/parent', branchAnswer: 'http502', repo: { defaultBranch: 'main' },
    expected: 'tom/parent', checksGithub: true,
  },
  {
    name: 'a network error',
    stored: 'tom/parent', branchAnswer: 'network', repo: { defaultBranch: 'main' },
    expected: 'tom/parent', checksGithub: true,
  },
  {
    name: 'a 403 on the branch read',
    stored: 'tom/parent', branchAnswer: 'rate403', repo: { defaultBranch: 'main' },
    expected: 'tom/parent', checksGithub: true,
  },
  {
    name: 'a 404 on a repository GitHub no longer shows us',
    stored: 'tom/parent', branchAnswer: 'missing', repo: 'unreadable',
    expected: 'tom/parent', checksGithub: true,
  },
  {
    name: 'a missing base that is already the default branch',
    stored: 'main', branchAnswer: 'missing', repo: { defaultBranch: 'main' },
    expected: 'main', checksGithub: true,
  },
  {
    name: 'a default branch that is the session branch',
    stored: 'tom/parent', branch: 'main', branchAnswer: 'missing', repo: { defaultBranch: 'main' },
    expected: 'tom/parent', checksGithub: true,
  },
  {
    name: 'a base that is the session branch',
    stored: 'main', branch: 'main', branchAnswer: 'missing', repo: { defaultBranch: 'master' },
    expected: 'main', checksGithub: false,
  },
  {
    name: 'an open PR whose base is not a valid branch name',
    stored: 'tom/parent', pr: { state: 'open', baseBranch: 'bad..name' }, branchAnswer: 'exists',
    expected: 'tom/parent', checksGithub: true,
  },
];

describe('reconcileBaseBranch', () => {
  let testDb: Awaited<ReturnType<typeof createTestDb>>;
  const branchExists = vi.spyOn(githubService, 'branchExists');
  const getRepository = vi.spyOn(githubService, 'getRepository');

  beforeEach(async () => {
    testDb = await createTestDb();
    const { db } = testDb;
    await seedUser(db, { id: 'owner-a' });
    await db.insert(workspaces).values({ id: 'ws-a', ownerId: 'owner-a', name: 'A' });
    await db.insert(repositories).values({ id: 'repo-a', workspaceId: 'ws-a', name: 'o/r', url: 'https://github.com/o/r' });
    resetRepoDefaultBranchCache();
    branchExists.mockReset();
    getRepository.mockReset();
  });

  afterEach(async () => {
    await testDb.cleanup();
  });

  async function seed(s: Pick<Scenario, 'stored' | 'branch' | 'pr'>, extra: object = {}) {
    if (s.pr) {
      await testDb.db.insert(pullRequests).values({
        id: 'p1', workspaceId: 'ws-a', repositoryId: 'repo-a', owner: 'o', repo: 'r', number: 7, state: s.pr.state,
        lastSummary: s.pr.baseBranch ? { baseBranch: s.pr.baseBranch, headBranch: 'tom/child' } : { headBranch: 'tom/child' },
      });
    }
    await testDb.db.insert(workbenches).values({
      id: 'w1', workspaceId: 'ws-a', repositoryId: 'repo-a', repoFullName: 'o/r', name: 'paris',
      branch: s.branch ?? 'tom/child', baseBranch: s.stored, runtime: 'sandbox', agent: 'claude', status: 'provisioning',
      pullRequestId: s.pr ? 'p1' : null, ...extra,
    });
    await testDb.db.insert(workbenchChats).values({ id: 'c1', workbenchId: 'w1', workspaceId: 'ws-a', title: 'Chat', agent: 'claude' });
    return (await getWorkbench('w1'))!;
  }

  function answer(branch: BranchAnswer | undefined, repo: RepoAnswer | undefined) {
    branchExists.mockImplementation(async () => {
      switch (branch) {
        case 'exists': return true;
        case 'missing': return false;
        case 'http502': throw new GitHubApiError('Bad gateway', 502);
        case 'rate403': throw new GitHubApiError('rate limited', 403);
        case 'network': throw new TypeError('fetch failed');
        default: throw new Error('branchExists was not expected');
      }
    });
    getRepository.mockImplementation(async () => {
      if (!repo || repo === 'unreadable') throw new GitHubApiError('Not Found', 404);
      return { default_branch: repo.defaultBranch } as GitHubRepo;
    });
  }

  async function notes(): Promise<string[]> {
    const rows = await testDb.db.select({ event: workbenchEvents.event }).from(workbenchEvents).where(eq(workbenchEvents.chatId, 'c1'));
    return rows.filter((r) => r.event.subtype === 'base_branch_changed').map((r) => String(r.event.text));
  }

  it.each(scenarios)('$name', async (s) => {
    const row = await seed(s);
    answer(s.branchAnswer, s.repo);

    const result = await reconcileBaseBranch(row);

    expect(result.baseBranch).toBe(s.expected);
    expect((await getWorkbench('w1'))!.baseBranch).toBe(s.expected);
    expect(branchExists).toHaveBeenCalledTimes(s.checksGithub ? 1 : 0);
    if (s.checksGithub) expect(branchExists).toHaveBeenCalledWith('ws-a', 'o', 'r', s.stored);
    const written = await notes();
    if (s.expected === s.stored) {
      expect(written).toEqual([]);
    } else {
      expect(written).toHaveLength(1);
      if (s.note) expect(written[0]).toBe(s.note);
    }
  });

  it('does not overwrite a base another write changed first', async () => {
    const row = await seed({ stored: 'tom/parent', pr: { state: 'open', baseBranch: 'main' } });
    await testDb.db.update(workbenches).set({ baseBranch: 'release' }).where(eq(workbenches.id, 'w1'));

    const result = await reconcileBaseBranch(row);

    expect((await getWorkbench('w1'))!.baseBranch).toBe('release');
    expect(result.baseBranch).toBe('release');
    expect(await notes()).toEqual([]);
  });

  it('leaves a thread alone', async () => {
    const row = await seed({ stored: 'tom/parent' }, { kind: 'thread' });
    answer('missing', { defaultBranch: 'main' });

    expect((await reconcileBaseBranch(row)).baseBranch).toBe('tom/parent');
    expect(branchExists).not.toHaveBeenCalled();
    expect((await getWorkbench('w1'))!.baseBranch).toBe('tom/parent');
  });

  it('keeps the row when the reconcile itself throws', async () => {
    const row = await seed({ stored: 'tom/parent' });
    answer('missing', { defaultBranch: 'main' });

    const result = await reconcileBaseBranch({ ...row, repoFullName: undefined as unknown as string });

    expect(result.baseBranch).toBe('tom/parent');
    expect((await getWorkbench('w1'))!.baseBranch).toBe('tom/parent');
  });

  it('shows the note in the transcript as a plain line', () => {
    const text = baseBranchNote('tom/parent', 'main', 'default_branch');
    const blocks = buildBlocks([{ type: 'system', subtype: 'base_branch_changed', text }]);
    expect(blocks).toEqual([expect.objectContaining({ kind: 'system', text })]);
  });

  it('reads the PR base as an accessor, never the summary or the body', () => {
    const sqlText = linkedPrBaseQuery('p1', 'ws-a').toSQL().sql;
    expect(sqlText).not.toMatch(/select \*/i);
    expect(sqlText).toContain(`"last_summary" ->> 'baseBranch'`);
    expect(sqlText).not.toMatch(/"last_summary"\s*,|"last_summary"\s+from/);
    expect(sqlText).not.toContain('"body"');
  });
});
