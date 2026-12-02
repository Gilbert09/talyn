import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { githubService, type GitTreeEntry } from '../services/github.js';
import { listRepositoryFilePaths, resetRepositoryFilesCache } from '../services/repositoryFiles.js';

type Tree = { entries: GitTreeEntry[]; truncated: boolean } | null;

const blob = (path: string): GitTreeEntry => ({ path, type: 'blob', mode: '100644', sha: `b:${path}` });
const dir = (path: string, sha: string): GitTreeEntry => ({ path, type: 'tree', mode: '040000', sha });
const submodule = (path: string): GitTreeEntry => ({ path, type: 'commit', mode: '160000', sha: `c:${path}` });

/** Fake GitHub trees: `recursive` and `level` map a treeish to its response. */
function mockTrees(recursive: Record<string, Tree>, level: Record<string, Tree> = {}) {
  const recursiveSpy = vi.spyOn(githubService, 'getTreeRecursive').mockImplementation(async (_ws, _o, _r, treeish) => {
    if (!(treeish in recursive)) throw new Error(`no recursive tree for ${treeish}`);
    return recursive[treeish]!;
  });
  const levelSpy = vi.spyOn(githubService, 'getTreeLevel').mockImplementation(async (_ws, _o, _r, treeish) => {
    if (!(treeish in level)) throw new Error(`no tree level for ${treeish}`);
    return level[treeish]!;
  });
  return { recursiveSpy, levelSpy };
}

describe('listRepositoryFilePaths', () => {
  beforeEach(() => resetRepositoryFilesCache());
  afterEach(() => vi.restoreAllMocks());

  it.each<[string, Tree, string[]]>([
    ['a missing tree', null, []],
    ['an empty tree', { entries: [], truncated: false }, []],
    [
      'a whole tree, without directories or submodules',
      { entries: [blob('README.md'), dir('src', 't1'), blob('src/app.ts'), submodule('vendor/lib')], truncated: false },
      ['README.md', 'src/app.ts'],
    ],
  ])('returns the files of %s with one request', async (_name, tree, expected) => {
    const { recursiveSpy, levelSpy } = mockTrees({ HEAD: tree });

    expect(await listRepositoryFilePaths('ws1', 'acme', 'small')).toEqual(expected);
    expect(recursiveSpy).toHaveBeenCalledTimes(1);
    expect(recursiveSpy).toHaveBeenCalledWith('ws1', 'acme', 'small', 'HEAD');
    expect(levelSpy).not.toHaveBeenCalled();
  });

  it('does not cache a whole tree, so a small repository stays fresh', async () => {
    const { recursiveSpy } = mockTrees({ HEAD: { entries: [blob('a.ts')], truncated: false } });

    await listRepositoryFilePaths('ws1', 'acme', 'small');
    await listRepositoryFilePaths('ws1', 'acme', 'small');

    expect(recursiveSpy).toHaveBeenCalledTimes(2);
  });

  it('reads each directory on its own when the whole tree is truncated', async () => {
    mockTrees(
      {
        HEAD: { entries: [blob('README.md'), blob('frontend/a.ts')], truncated: true },
        fe: { entries: [blob('a.ts'), dir('lib', 'x'), blob('lib/b.ts')], truncated: false },
        pr: { entries: [blob('signals/s.py'), blob('warehouse_sources/w.py')], truncated: false },
      },
      { HEAD: { entries: [blob('README.md'), dir('frontend', 'fe'), dir('products', 'pr'), submodule('vendor')], truncated: false } }
    );

    expect(await listRepositoryFilePaths('ws1', 'PostHog', 'posthog')).toEqual([
      'README.md',
      'frontend/a.ts',
      'frontend/lib/b.ts',
      'products/signals/s.py',
      'products/warehouse_sources/w.py',
    ]);
  });

  it('splits a subdirectory again when its own tree is truncated', async () => {
    const { levelSpy } = mockTrees(
      {
        HEAD: { entries: [], truncated: true },
        pr: { entries: [blob('a/one.py')], truncated: true },
        a: { entries: [blob('one.py')], truncated: false },
        z: { entries: [blob('deep/two.py')], truncated: false },
      },
      {
        HEAD: { entries: [dir('products', 'pr')], truncated: false },
        pr: { entries: [blob('top.py'), dir('a', 'a'), dir('z', 'z')], truncated: false },
      }
    );

    expect(await listRepositoryFilePaths('ws1', 'acme', 'mono')).toEqual([
      'products/a/one.py',
      'products/top.py',
      'products/z/deep/two.py',
    ]);
    expect(levelSpy.mock.calls.map((c) => c[3])).toEqual(['HEAD', 'pr']);
  });

  it('skips a subdirectory that GitHub cannot resolve', async () => {
    mockTrees(
      { HEAD: { entries: [], truncated: true }, gone: null, ok: { entries: [blob('f.ts')], truncated: false } },
      { HEAD: { entries: [dir('gone', 'gone'), dir('ok', 'ok')], truncated: false } }
    );

    expect(await listRepositoryFilePaths('ws1', 'acme', 'mono')).toEqual(['ok/f.ts']);
  });

  it('caches a split list per workspace and repository', async () => {
    const { recursiveSpy } = mockTrees(
      { HEAD: { entries: [], truncated: true }, s: { entries: [blob('f.ts')], truncated: false } },
      { HEAD: { entries: [dir('src', 's')], truncated: false } }
    );

    await listRepositoryFilePaths('ws1', 'acme', 'mono');
    expect(await listRepositoryFilePaths('ws1', 'ACME', 'Mono')).toEqual(['src/f.ts']);
    expect(recursiveSpy).toHaveBeenCalledTimes(2);

    await listRepositoryFilePaths('ws2', 'acme', 'mono');
    expect(recursiveSpy).toHaveBeenCalledTimes(4);
  });

  it('reads the repository again after the cache expires', async () => {
    vi.useFakeTimers();
    try {
      const { recursiveSpy } = mockTrees(
        { HEAD: { entries: [], truncated: true }, s: { entries: [blob('f.ts')], truncated: false } },
        { HEAD: { entries: [dir('src', 's')], truncated: false } }
      );

      await listRepositoryFilePaths('ws1', 'acme', 'mono');
      vi.advanceTimersByTime(5 * 60_000 + 1);
      await listRepositoryFilePaths('ws1', 'acme', 'mono');

      expect(recursiveSpy).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one walk between calls that arrive together', async () => {
    const { recursiveSpy } = mockTrees(
      { HEAD: { entries: [], truncated: true }, s: { entries: [blob('f.ts')], truncated: false } },
      { HEAD: { entries: [dir('src', 's')], truncated: false } }
    );

    const [a, b] = await Promise.all([
      listRepositoryFilePaths('ws1', 'acme', 'mono'),
      listRepositoryFilePaths('ws1', 'acme', 'mono'),
    ]);

    expect(a).toEqual(['src/f.ts']);
    expect(b).toBe(a);
    expect(recursiveSpy).toHaveBeenCalledTimes(2);
  });

  it('stops at the request limit and returns the files it has', async () => {
    const dirs = Array.from({ length: 450 }, (_, i) => dir(`d${String(i).padStart(3, '0')}`, `d${i}`));
    const recursive: Record<string, Tree> = { HEAD: { entries: [], truncated: true } };
    for (let i = 0; i < dirs.length; i++) recursive[`d${i}`] = { entries: [blob('f.ts')], truncated: false };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { recursiveSpy } = mockTrees(recursive, { HEAD: { entries: dirs, truncated: false } });

    const paths = await listRepositoryFilePaths('ws1', 'acme', 'huge');

    // One level request for the root, then 399 directories.
    expect(paths).toHaveLength(399);
    expect(recursiveSpy).toHaveBeenCalledTimes(400);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('partial'));
  });

  it('passes on a GitHub failure and does not cache it', async () => {
    const { recursiveSpy } = mockTrees({ HEAD: { entries: [], truncated: true } }, {});
    recursiveSpy.mockRejectedValueOnce(new Error('GitHub API error: 403'));

    await expect(listRepositoryFilePaths('ws1', 'acme', 'mono')).rejects.toThrow(/403/);

    recursiveSpy.mockResolvedValueOnce({ entries: [blob('a.ts')], truncated: false });
    expect(await listRepositoryFilePaths('ws1', 'acme', 'mono')).toEqual(['a.ts']);
  });
});
