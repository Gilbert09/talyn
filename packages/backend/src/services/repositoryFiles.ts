import { githubService, type GitTreeEntry } from './github.js';

const CONCURRENCY = 4;
// A safety stop for a giant repository: PostHog/posthog needs about 50 requests.
const MAX_SPLIT_REQUESTS = 400;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX = 20;

interface CachedPaths {
  paths: string[];
  at: number;
}

const cache = new Map<string, CachedPaths>();
const inFlight = new Map<string, Promise<string[]>>();

function blobPaths(entries: GitTreeEntry[], prefix: string): string[] {
  return entries.filter((e) => e.type === 'blob').map((e) => prefix + e.path);
}

/**
 * Every file path on the default branch, for the `@` file picker.
 *
 * GitHub cuts a recursive tree off at about 100k entries or 7 MB and sets
 * `truncated`. A large monorepo (PostHog/posthog) passes that limit, so the
 * list then stops part way through the alphabet. For such a repository, this
 * reads one level of the root and gets each subdirectory recursively. It
 * splits a subdirectory again when its own tree is truncated.
 */
export async function listRepositoryFilePaths(workspaceId: string, owner: string, repo: string): Promise<string[]> {
  const key = `${workspaceId}:${owner}/${repo}`.toLowerCase();
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.paths;

  const running = inFlight.get(key);
  if (running) return running;

  const job = (async () => {
    const whole = await githubService.getTreeRecursive(workspaceId, owner, repo, 'HEAD');
    if (!whole) return [];
    if (!whole.truncated) return blobPaths(whole.entries, '');
    const paths = await splitTree(workspaceId, owner, repo);
    cache.delete(key);
    cache.set(key, { paths, at: Date.now() });
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
    return paths;
  })();
  inFlight.set(key, job);
  try {
    return await job;
  } finally {
    inFlight.delete(key);
  }
}

async function splitTree(workspaceId: string, owner: string, repo: string): Promise<string[]> {
  const paths: string[] = [];
  let requests = 0;
  const pending: Array<{ sha: string; prefix: string }> = [];

  const readLevel = async (treeish: string, prefix: string) => {
    requests++;
    const level = await githubService.getTreeLevel(workspaceId, owner, repo, treeish);
    if (!level) return;
    paths.push(...blobPaths(level.entries, prefix));
    for (const e of level.entries) {
      if (e.type === 'tree') pending.push({ sha: e.sha, prefix: `${prefix}${e.path}/` });
    }
  };

  await readLevel('HEAD', '');
  while (pending.length > 0 && requests < MAX_SPLIT_REQUESTS) {
    const batch = pending.splice(0, MAX_SPLIT_REQUESTS - requests);
    const split: Array<{ sha: string; prefix: string }> = [];
    await mapLimited(batch, CONCURRENCY, async (dir) => {
      requests++;
      const tree = await githubService.getTreeRecursive(workspaceId, owner, repo, dir.sha);
      if (!tree) return;
      if (tree.truncated) split.push(dir);
      else paths.push(...blobPaths(tree.entries, dir.prefix));
    });
    for (const dir of split) {
      if (requests >= MAX_SPLIT_REQUESTS) break;
      await readLevel(dir.sha, dir.prefix);
    }
  }
  if (pending.length > 0) {
    console.warn(`[repositoryFiles] ${owner}/${repo}: stopped after ${requests} tree requests; the file list is partial`);
  }
  return paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function mapLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  });
  await Promise.all(workers);
}

/** Tests only. */
export function resetRepositoryFilesCache(): void {
  cache.clear();
  inFlight.clear();
}
