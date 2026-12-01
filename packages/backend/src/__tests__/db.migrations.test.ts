import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { workspaces, workbenches, sessionMcpTokens } from '../db/schema.js';
import { seedUser } from './helpers/testDb.js';
import { createTestDb } from './helpers/testDb.js';

describe('Drizzle migration', () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    await cleanup?.();
    cleanup = null;
  });

  it('backfills parent links and clears them when the parent is deleted', async () => {
    const testDb = await createTestDb();
    cleanup = testDb.cleanup;
    await seedUser(testDb.db, { id: 'parent-owner' });
    await testDb.db.insert(workspaces).values({ id: 'parent-ws', ownerId: 'parent-owner', name: 'Test' });
    for (const id of ['parent', 'child', 'unrelated']) {
      await testDb.db.insert(workbenches).values({
        id, workspaceId: 'parent-ws', name: id, branch: id, baseBranch: 'main', repoFullName: 'acme/app', runtime: 'sandbox', agent: 'claude',
      });
    }
    await testDb.db.insert(sessionMcpTokens).values({
      id: 'child-token', workbenchId: 'child', ownerId: 'parent-owner', parentWorkbenchId: 'parent', tokenHash: 'hash', tokenCiphertext: {},
    });
    await testDb.pglite.exec('ALTER TABLE workbenches DROP COLUMN parent_workbench_id; ALTER TABLE workbenches DROP COLUMN notify_parent;');
    const migration = readFileSync(path.resolve(__dirname, '../db/migrations/0145_session_parents.sql'), 'utf8');
    for (const statement of migration.split('--> statement-breakpoint')) await testDb.pglite.exec(statement);
    const rows = await testDb.db.select({ id: workbenches.id, parentId: workbenches.parentWorkbenchId, notify: workbenches.notifyParent }).from(workbenches);
    expect(rows).toEqual(expect.arrayContaining([
      { id: 'child', parentId: 'parent', notify: false }, { id: 'unrelated', parentId: null, notify: false },
    ]));
    const index = await testDb.pglite.query("SELECT indexname FROM pg_indexes WHERE indexname = 'idx_workbenches_parent'");
    expect(index.rows).toHaveLength(1);
    await testDb.db.delete(workbenches).where(eq(workbenches.id, 'parent'));
    expect(await testDb.db.select({ parentId: workbenches.parentWorkbenchId }).from(workbenches).where(eq(workbenches.id, 'child'))).toEqual([{ parentId: null }]);
  });

  it('adds nullable review tokens without changing old costs and can run twice', async () => {
    const testDb = await createTestDb();
    cleanup = testDb.cleanup;
    await seedUser(testDb.db, { id: 'usage-owner' });
    await testDb.pglite.exec(`
      INSERT INTO workspaces (id, owner_id, name) VALUES ('usage-ws', 'usage-owner', 'Usage');
      INSERT INTO repositories (id, workspace_id, name, url) VALUES ('usage-repo', 'usage-ws', 'o/r', 'https://github.com/o/r');
      INSERT INTO pull_requests (id, workspace_id, repository_id, owner, repo, number, state) VALUES ('usage-pr', 'usage-ws', 'usage-repo', 'o', 'r', 1, 'open');
      INSERT INTO pr_code_reviews (id, workspace_id, repository_id, pull_request_id) VALUES ('usage-rv', 'usage-ws', 'usage-repo', 'usage-pr');
      INSERT INTO pr_code_review_runs (id, workspace_id, review_id, cycle, kind, cost_usd) VALUES ('usage-run', 'usage-ws', 'usage-rv', 1, 'lens', 5400);
      ALTER TABLE pr_code_review_runs DROP COLUMN input_tokens, DROP COLUMN output_tokens, DROP COLUMN cache_read_tokens, DROP COLUMN cache_write_tokens;
    `);
    const migration = readFileSync(path.resolve(__dirname, '../db/migrations/0153_review_unit_tokens.sql'), 'utf8');
    for (let pass = 0; pass < 2; pass++) {
      for (const statement of migration.split('--> statement-breakpoint')) await testDb.pglite.exec(statement);
    }
    const { rows } = await testDb.pglite.query('SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd FROM pr_code_review_runs');
    expect(rows).toEqual([{ input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, cost_usd: '5400.0000' }]);
  });

  it('creates every expected table when applied to a fresh database', async () => {
    const testDb = await createTestDb();
    cleanup = testDb.cleanup;

    const result = await testDb.pglite.query<{ table_name: string }>(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `);
    const tables = result.rows.map((r) => r.table_name);

    for (const expected of [
      'users',
      'workspaces',
      'repositories',
      'integrations',
      'environments',
      'tasks',
      'settings',
      'pull_requests',
      'github_installations',
      'pr_code_reviews',
      'pr_code_review_runs',
      'pr_code_review_findings',
      'pr_code_review_events',
    ]) {
      expect(tables).toContain(expected);
    }

    // The local-execution tables are dropped in the cloud-only refactor;
    // inbox_items is dropped with the inbox feature removal.
    for (const gone of ['agents', 'backlog_sources', 'backlog_items', 'inbox_items']) {
      expect(tables).not.toContain(gone);
    }
  });

  it('pull_requests has the expected columns + (workspace, repo, number) is unique', async () => {
    const testDb = await createTestDb();
    cleanup = testDb.cleanup;

    const colsRes = await testDb.pglite.query<{ column_name: string }>(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'pull_requests'
    `);
    const cols = colsRes.rows.map((r) => r.column_name);
    for (const c of [
      'id',
      'workspace_id',
      'repository_id',
      'task_id',
      'owner',
      'repo',
      'number',
      'state',
      'watching',
      'merged_at',
      'last_polled_at',
      'last_summary',
      'last_review_id',
      'last_review_comment_id',
      'last_comment_id',
      'last_check_digest',
    ]) {
      expect(cols).toContain(c);
    }

    // Unique constraint on (workspace_id, repository_id, number) is the
    // upsert key the poller relies on. Without it, the same PR seen
    // twice in one tick would double-insert.
    const idxRes = await testDb.pglite.query<{ indexname: string; indexdef: string }>(`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'pull_requests'
    `);
    const uq = idxRes.rows.find(
      (r) => r.indexname === 'uq_pull_requests_workspace_repo_number'
    );
    expect(uq).toBeDefined();
    expect(uq?.indexdef).toMatch(/UNIQUE/);
    expect(uq?.indexdef).toMatch(/workspace_id/);
    expect(uq?.indexdef).toMatch(/repository_id/);
    expect(uq?.indexdef).toMatch(/number/);
  });

  it('gives merge_queue_entries the stack columns + indexes the branch lookups', async () => {
    const testDb = await createTestDb();
    cleanup = testDb.cleanup;

    const colsRes = await testDb.pglite.query<{ column_name: string }>(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'merge_queue_entries'
    `);
    const cols = colsRes.rows.map((r) => r.column_name);
    expect(cols).toContain('stack_parent_number');
    expect(cols).toContain('retarget_attempts');

    // Resolving a stack parent asks "which open PR's HEAD is this branch?" —
    // the reverse of every other base-branch lookup, and branch names live
    // only inside the last_summary jsonb. Without these expression indexes
    // every group walk sequential-scans pull_requests.
    const idxRes = await testDb.pglite.query<{ indexname: string; indexdef: string }>(`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'pull_requests'
    `);
    const names = idxRes.rows.map((r) => r.indexname);
    expect(names).toContain('idx_pr_repo_head_branch');
    expect(names).toContain('idx_pr_repo_base_branch');
    const head = idxRes.rows.find((r) => r.indexname === 'idx_pr_repo_head_branch');
    expect(head?.indexdef).toMatch(/headBranch/);
    expect(head?.indexdef).toMatch(/repository_id/);
  });

  it('workspaces and environments have owner_id columns', async () => {
    const testDb = await createTestDb();
    cleanup = testDb.cleanup;

    for (const table of ['workspaces', 'environments']) {
      const result = await testDb.pglite.query<{ column_name: string }>(`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = '${table}'
      `);
      const cols = result.rows.map((r) => r.column_name);
      expect(cols).toContain('owner_id');
    }
  });

  it('gives tasks the cloud-only columns and drops the local-exec ones', async () => {
    const testDb = await createTestDb();
    cleanup = testDb.cleanup;

    const result = await testDb.pglite.query<{ column_name: string }>(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tasks'
    `);
    const cols = result.rows.map((r) => r.column_name);

    expect(cols).toContain('repository_id');
    expect(cols).toContain('branch');
    expect(cols).toContain('assigned_environment_id');
    expect(cols).toContain('transcript');
    expect(cols).toContain('metadata');
    // Local-execution columns are gone.
    expect(cols).not.toContain('terminal_output');
    expect(cols).not.toContain('assigned_agent_id');
  });

  it('slims environments to a secret-free marker (no daemon columns)', async () => {
    const testDb = await createTestDb();
    cleanup = testDb.cleanup;

    const result = await testDb.pglite.query<{ column_name: string }>(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'environments'
    `);
    const cols = result.rows.map((r) => r.column_name);
    expect(cols).toContain('type');
    expect(cols).toContain('config');
    for (const gone of [
      'device_token_hash',
      'last_seen_at',
      'autonomous_bypass_permissions',
      'renderer',
      'tool_allowlist',
      'daemon_version',
      'auto_update_daemon',
    ]) {
      expect(cols).not.toContain(gone);
    }
  });

  it('enables RLS on every surviving user-scoped table (settings stays global)', async () => {
    const testDb = await createTestDb();
    cleanup = testDb.cleanup;

    const result = await testDb.pglite.query<{ tablename: string; rowsecurity: boolean }>(`
      SELECT tablename, rowsecurity FROM pg_tables
      WHERE schemaname = 'public'
    `);
    const map = new Map(result.rows.map((r) => [r.tablename, r.rowsecurity]));

    for (const table of [
      'users',
      'workspaces',
      'environments',
      'repositories',
      'integrations',
      'tasks',
      'pull_requests',
    ]) {
      expect(map.get(table)).toBe(true);
    }
    expect(map.get('settings')).toBe(false);
  });

  it('creates admin_audit_log as a backend-pool-only table (RLS on, no policy)', async () => {
    const testDb = await createTestDb();
    cleanup = testDb.cleanup;

    const colsRes = await testDb.pglite.query<{ column_name: string }>(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'admin_audit_log'
    `);
    const cols = colsRes.rows.map((r) => r.column_name);
    for (const c of [
      'id',
      'at',
      'actor_id',
      'actor_email',
      'action',
      'target_kind',
      'target_id',
      'reason',
      'params',
      'before',
      'after',
      'outcome',
      'error',
      'duration_ms',
      'request_id',
      'ip',
      'user_agent',
    ]) {
      expect(cols).toContain(c);
    }

    // The security property is RLS enabled with NO policy: only the
    // privileged pool role (which bypasses RLS) can read or write. Assert
    // both halves rather than trusting the migration's comment — an
    // `authenticated` policy added here later would silently expose who
    // comped whom to any JWT connection.
    const rlsRes = await testDb.pglite.query<{ rowsecurity: boolean }>(`
      SELECT rowsecurity FROM pg_tables
      WHERE schemaname = 'public' AND tablename = 'admin_audit_log'
    `);
    expect(rlsRes.rows[0]?.rowsecurity).toBe(true);

    const polRes = await testDb.pglite.query<{ policyname: string }>(`
      SELECT policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'admin_audit_log'
    `);
    expect(polRes.rows).toHaveLength(0);

    // The trail must survive an account wipe, which cascades from users.
    // A FK on actor_id would take the audit row with it — the one row you
    // most want after an account is deleted.
    const fkRes = await testDb.pglite.query<{ constraint_name: string }>(`
      SELECT tc.constraint_name FROM information_schema.table_constraints tc
      WHERE tc.table_schema = 'public'
        AND tc.table_name = 'admin_audit_log'
        AND tc.constraint_type = 'FOREIGN KEY'
    `);
    expect(fkRes.rows).toHaveLength(0);
  });
  it('creates session_mcp_tokens as backend-pool-only with one token per session', async () => {
    const testDb = await createTestDb();
    cleanup = testDb.cleanup;
    const rls = await testDb.pglite.query<{ rowsecurity: boolean }>(
      `SELECT rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename = 'session_mcp_tokens'`
    );
    expect(rls.rows).toEqual([{ rowsecurity: true }]);
    const policies = await testDb.pglite.query(
      `SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'session_mcp_tokens'`
    );
    expect(policies.rows).toHaveLength(0);
    const idx = await testDb.pglite.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'session_mcp_tokens'`
    );
    const byName = new Map(idx.rows.map((r) => [r.indexname, r.indexdef]));
    expect(byName.get('uq_session_mcp_tokens_workbench')).toMatch(/UNIQUE.*workbench_id/);
    expect(byName.get('uq_session_mcp_tokens_token_hash')).toMatch(/UNIQUE.*token_hash/);
  });
  it('creates the Slack tables as backend-pool-only (RLS on, no policy) with their unique keys', async () => {
    const testDb = await createTestDb();
    cleanup = testDb.cleanup;
    const slackTables = ['slack_installations', 'slack_user_links', 'slack_events', 'slack_oauth_states'];

    const rls = await testDb.pglite.query<{ tablename: string; rowsecurity: boolean }>(`
      SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public'
    `);
    const map = new Map(rls.rows.map((r) => [r.tablename, r.rowsecurity]));
    for (const table of slackTables) expect(map.get(table)).toBe(true);

    const policies = await testDb.pglite.query<{ tablename: string }>(`
      SELECT tablename FROM pg_policies WHERE schemaname = 'public' AND tablename LIKE 'slack_%'
    `);
    expect(policies.rows).toHaveLength(0);

    // One Slack identity per (team, Slack user), and one per Talyn user per team.
    const idx = await testDb.pglite.query<{ indexname: string; indexdef: string }>(`
      SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'slack_user_links'
    `);
    const byName = new Map(idx.rows.map((r) => [r.indexname, r.indexdef]));
    expect(byName.get('uq_slack_user_links_team_slack_user')).toMatch(/UNIQUE.*team_id.*slack_user_id/);
    expect(byName.get('uq_slack_user_links_team_user')).toMatch(/UNIQUE.*team_id.*user_id/);
  });
});
