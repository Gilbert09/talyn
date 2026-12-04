import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomBytes } from 'crypto';
import { eq } from 'drizzle-orm';
import type { CloudProviderType, FleetAgent } from '@talyn/shared';
import { failoverExhaustedRun, nextHop } from '../services/cloudProviders/quotaFailover.js';
import {
  clearExhaustedAgent,
  heldBackAgents,
} from '../services/selfHosted/exhaustedQuota.js';
import { registerCloudProvider, getCloudProvider } from '../services/cloudProviders/registry.js';
import { resetFeatureFlagsForTests } from '../services/featureFlags.js';
import { taskQueueService } from '../services/taskQueue.js';
import type { CloudTaskProvider } from '../services/cloudProviders/types.js';
import { createTestDb, seedUser, TEST_USER_ID } from './helpers/testDb.js';
import type { Database } from '../db/client.js';
import {
  workspaces as workspacesTable,
  environments as environmentsTable,
  repositories as repositoriesTable,
  integrations as integrationsTable,
  fleetAccounts,
  tasks as tasksTable,
} from '../db/schema.js';

/**
 * Moving a run whose own subscription is spent.
 *
 * The order under test is the product decision: the fleet's OTHER agent first
 * (a subscription the workspace has already paid for), then the metered
 * providers. Getting it backwards means stepping over a working Codex
 * subscription on the way to a bill, which is the whole reason this cannot
 * just defer to `resolveCloudEnvChain` — that resolver thinks in providers and
 * the fleet is one provider with two agents behind it.
 */

function fakeProvider(type: CloudProviderType): CloudTaskProvider {
  return {
    type,
    displayName: type === 'selfhosted' ? 'Talyn Fleet' : 'PostHog Code',
    validateCredentials: vi.fn(async () => ({ ok: true })),
    hasCredentials: vi.fn(async () => true),
    removeCredentials: vi.fn(async () => {}),
    dispatch: vi.fn(async () => ({ ok: true as const, remoteId: 'r1' })),
    reconcile: vi.fn(async () => {}),
    stopStreaming: vi.fn(() => {}),
  };
}

/** Whatever `fleetAgentStatus` should report for this workspace. */
async function connectAgents(
  db: Database,
  agents: FleetAgent[],
  opts: { reauth?: FleetAgent[] } = {},
): Promise<void> {
  const config: Record<string, unknown> = {};
  const reauth = opts.reauth ?? [];
  if (agents.includes('claude')) {
    config.claudeOAuth = reauth.includes('claude')
      ? { accessTokenEnc: 'x', reauthRequiredAt: new Date().toISOString() }
      : { accessTokenEnc: 'x' };
  }
  if (agents.includes('codex')) {
    config.codexOAuth = reauth.includes('codex')
      ? { accessTokenEnc: 'y', reauthRequiredAt: new Date().toISOString() }
      : { accessTokenEnc: 'y' };
  }
  await db
    .delete(integrationsTable)
    .where(eq(integrationsTable.workspaceId, 'ws1'));
  await db.delete(fleetAccounts).where(eq(fleetAccounts.workspaceId, 'ws1'));
  await db.insert(integrationsTable).values({
    id: 'int-fleet',
    workspaceId: 'ws1',
    type: 'selfhosted',
    enabled: true,
    config,
  });
}

const DETAIL =
  'harness_no_output: 400 {"error":{"message":"You\'re out of extra usage."}}';

describe('quota failover', () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  const originals = new Map<CloudProviderType, CloudTaskProvider | null>();

  it.each([false, true])('allows Antigravity failover only for sessions: %s', async (sessions) => {
    vi.stubEnv('ANTIGRAVITY_ENABLED', 'true');
    await connectAgents(db, []);
    await db.insert(fleetAccounts).values({ id: 'google', workspaceId: 'ws1', agent: 'antigravity', kind: 'gemini_key', label: 'Gemini', priority: 0, credential: { keyEnc: 'opaque' } });
    const next = await nextHop('ws1', new Set(), { fleetOnly: true, sessions });
    expect(next).toEqual(sessions ? { kind: 'fleet', agent: 'antigravity', accountId: 'google', accountLabel: 'Gemini' } : null);
  });

  it.each([
    [['claude', 'codex', 'antigravity'], 'codex'],
    [['antigravity', 'codex', 'claude'], 'antigravity'],
  ] as const)('uses the saved order %j for fleet fallback', async (order, expected) => {
    vi.stubEnv('ANTIGRAVITY_ENABLED', 'true');
    await db.update(workspacesTable).set({ settings: { fleetAgentOrder: [...order] } }).where(eq(workspacesTable.id, 'ws1'));
    await db.insert(fleetAccounts).values([
      { id: 'codex', workspaceId: 'ws1', agent: 'codex', kind: 'openai_key', label: 'Codex', priority: 1, credential: { keyEnc: 'opaque' } },
      { id: 'google', workspaceId: 'ws1', agent: 'antigravity', kind: 'gemini_key', label: 'Gemini', priority: 0, credential: { keyEnc: 'opaque' } },
    ]);
    const next = await nextHop('ws1', new Set(['fleet:claude']), { fleetOnly: true, sessions: true });
    expect(next).toMatchObject({ kind: 'fleet', agent: expected });
    const sameAgent = await nextHop('ws1', new Set(), { fleetOnly: true, sessions: true, sameAgent: 'codex' });
    expect(sameAgent).toMatchObject({ kind: 'fleet', agent: 'codex' });
  });

  /** What the vendor says when `noteExhaustedAgent` checks the claim. */
  function vendorAnswers(kind: 'confirms' | 'serves'): void {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      kind === 'confirms'
        ? new Response(
            JSON.stringify({
              type: 'error',
              error: { type: 'invalid_request_error', message: "You're out of extra usage." },
            }),
            { status: 400 },
          )
        : new Response(JSON.stringify({ id: 'msg_1', content: [] }), { status: 200 }),
    );
  }

  beforeEach(async () => {
    vendorAnswers('confirms');
    ({ db, cleanup } = await createTestDb());
    taskQueueService.resetForTests();
    await seedUser(db, { id: TEST_USER_ID, email: 'tom@example.com' });
    await db.insert(workspacesTable).values({
      id: 'ws1',
      ownerId: TEST_USER_ID,
      name: 'ws',
      settings: { defaultCloudProvider: 'selfhosted' },
    });
    await db.insert(environmentsTable).values([
      {
        id: 'fleet1',
        ownerId: TEST_USER_ID,
        name: 'Talyn Fleet',
        type: 'selfhosted',
        status: 'connected',
        config: { type: 'selfhosted' },
      },
      {
        id: 'ph1',
        ownerId: TEST_USER_ID,
        name: 'PostHog Code',
        type: 'posthog_code',
        status: 'connected',
        config: { type: 'posthog_code' },
      },
    ]);
    await db.insert(repositoriesTable).values({
      id: 'repo1',
      workspaceId: 'ws1',
      name: 'a/b',
      url: 'https://github.com/a/b',
      defaultBranch: 'main',
    });
    const now = new Date();
    await db.insert(tasksTable).values({
      id: 't1',
      workspaceId: 'ws1',
      type: 'code_writing',
      status: 'in_progress',
      priority: 'medium',
      title: 'exhausted run',
      description: 'd',
      prompt: 'do',
      repositoryId: 'repo1',
      assignedEnvironmentId: 'fleet1',
      metadata: { model: 'claude-sonnet-5', runAttempt: 1, cloudTask: { status: 'failed' } },
      createdAt: now,
      updatedAt: now,
    });
    for (const t of ['selfhosted', 'posthog_code'] as CloudProviderType[]) {
      originals.set(t, getCloudProvider(t));
      registerCloudProvider(fakeProvider(t));
    }
    process.env.FLEET_ALLOWED = 'true';
    // PostHog Code is retired by default. Most tests here cover the hop onto
    // it, which still runs where the flag is off. The retired cases set it.
    process.env.POSTHOG_CODE_RETIRED = 'false';
    resetFeatureFlagsForTests();
  });

  afterEach(async () => {
    taskQueueService.shutdown();
    taskQueueService.resetForTests();
    for (const [, p] of originals) if (p) registerCloudProvider(p);
    originals.clear();
    await cleanup();
    delete process.env.FLEET_ALLOWED;
    delete process.env.POSTHOG_CODE_RETIRED;
    resetFeatureFlagsForTests();
  });

  async function task(): Promise<{
    status: string;
    assignedEnvironmentId: string | null;
    metadata: Record<string, unknown>;
    result: { summary?: string; error?: string } | null;
  }> {
    const rows = await db
      .select({
        status: tasksTable.status,
        assignedEnvironmentId: tasksTable.assignedEnvironmentId,
        metadata: tasksTable.metadata,
        result: tasksTable.result,
      })
      .from(tasksTable)
      .where(eq(tasksTable.id, 't1'))
      .limit(1);
    const row = rows[0]!;
    return {
      status: row.status,
      assignedEnvironmentId: row.assignedEnvironmentId,
      metadata: (row.metadata ?? {}) as Record<string, unknown>,
      result: row.result as { summary?: string; error?: string } | null,
    };
  }

  const run = (exhausted: FleetAgent = 'claude') =>
    failoverExhaustedRun({ taskId: 't1', workspaceId: 'ws1', exhausted, detail: DETAIL });

  /**
   * A rate limit is not an exhausted subscription, and moves a different
   * distance: one hop onto another paid-for agent, and no further.
   *
   * `exhaustedQuota.ts` refuses to move for a rate limit at all, and its reason
   * is sound — the limit clears by waiting, so reaching a metered provider to
   * avoid the pause spends money for nothing. But that argument is about the
   * LAST hop. The first one is free, and leaving a connected Codex subscription
   * idle while a Claude rate limit kills the run is what Tom reported
   * (2026-09-28).
   */
  describe('a rate limit rather than an exhausted subscription', () => {
    const rateLimited = (exhausted: FleetAgent = 'claude') =>
      failoverExhaustedRun({
        taskId: 't1',
        workspaceId: 'ws1',
        exhausted,
        detail: "rate_limited: Rate limited by the Anthropic API — the account's limit",
        reason: 'rate_limited',
      });

    it('moves to the other fleet agent, which costs nothing extra', async () => {
      await connectAgents(db, ['claude', 'codex']);
      expect(await rateLimited()).toBe(true);

      const t = await task();
      expect(t.status).toBe('queued');
      expect(t.assignedEnvironmentId).toBe('fleet1');
      expect(t.metadata.quotaFailover).toMatchObject({ movedTo: 'Codex on Talyn Fleet' });
    });

    it('never spills to a metered provider — the wait ends on its own', async () => {
      // The whole distinction. With only one agent connected, an EXHAUSTED run
      // falls through to PostHog Code; a rate-limited one must not.
      await connectAgents(db, ['claude']);
      expect(await rateLimited()).toBeNull();

      const t = await task();
      // Untouched: the poller settles it the ordinary way, with the rate-limit
      // message that already says re-running is safe.
      expect(t.status).not.toBe('queued');
      expect(t.metadata.quotaFailover).toBeUndefined();
    });

    it('holds nothing back, so the next task may use that agent again', async () => {
      // A hold is for a subscription that needs topping up. Writing one here
      // would keep every later task off an agent that is fine in minutes.
      await connectAgents(db, ['claude', 'codex']);
      await rateLimited();
      expect(await heldBackAgents('ws1')).toEqual({});
    });

    it('says the subscription is fine, not that it is spent', async () => {
      await connectAgents(db, ['claude', 'codex']);
      await rateLimited();
      const note = String((await task()).metadata.quotaFailover &&
        ((await task()).metadata.quotaFailover as { note?: string }).note);
      expect(note).toMatch(/rate limiting/i);
      expect(note).toMatch(/clears on its own/i);
      // The exhaustion wording sends the reader to a billing page.
      expect(note).not.toMatch(/exhausted/i);
    });

    it('still walks the whole chain for a genuine exhaustion', async () => {
      // The regression guard: narrowing the rate-limit path must not narrow
      // the one it was modelled on.
      await connectAgents(db, ['claude']);
      expect(await run()).toBe(true);
      expect((await task()).metadata.quotaFailover).toMatchObject({
        movedTo: 'PostHog Code',
      });
    });
  });

  it('moves an exhausted Claude run to Codex on the fleet, not to PostHog Code', async () => {
    await connectAgents(db, ['claude', 'codex']);
    expect(await run()).toBe(true);

    const t = await task();
    expect(t.status).toBe('queued');
    // Still the fleet's env — the fleet is ONE provider, and the model is what
    // carries the vendor.
    expect(t.assignedEnvironmentId).toBe('fleet1');
    expect(String(t.metadata.model)).toMatch(/gpt/);
    expect(t.metadata.quotaFailover).toMatchObject({ movedTo: 'Codex on Talyn Fleet' });
  });

  /**
   * The 2026-09-21 case: Anthropic refused every run for a day while the same
   * credential answered a probe at the same minute. The work still has to get
   * done, so the run still moves — but nothing may be parked and nobody may be
   * sent to a billing page over a subscription that is fine.
   */
  it('moves a run the vendor will not confirm, without holding the agent back', async () => {
    await connectAgents(db, ['claude', 'codex']);
    // A credential the probe can actually read: the other tests here only need
    // the SHAPE of one, so they store a stub envelope, and an unreadable
    // credential is (correctly) an `unknown` verdict rather than a clean bill.
    const prior = process.env.TALYN_TOKEN_KEY;
    process.env.TALYN_TOKEN_KEY = randomBytes(32).toString('base64');
    const { encryptString } = await import('../services/tokenCrypto.js');
    const [existing] = await db
      .select({ config: integrationsTable.config })
      .from(integrationsTable)
      .where(eq(integrationsTable.workspaceId, 'ws1'))
      .limit(1);
    await db
      .update(integrationsTable)
      .set({
        // MERGED, not replaced: the OAuth stubs above are what
        // `fleetAgentStatus` reads to know which agents are connected at all,
        // and without them the hop leaves the fleet entirely.
        config: {
          ...(existing!.config as Record<string, unknown>),
          anthropicKeyEnc: encryptString('sk-ant-api-test'),
        },
      })
      .where(eq(integrationsTable.workspaceId, 'ws1'));
    vendorAnswers('serves');

    expect(await run()).toBe(true);

    const t = await task();
    expect(t.status).toBe('queued');
    expect(t.assignedEnvironmentId).toBe('fleet1');
    // No hold: the next task asks Claude again instead of inheriting a claim
    // nothing could verify.
    const holds = await db
      .select({ hold: fleetAccounts.quotaExhausted })
      .from(fleetAccounts)
      .where(eq(fleetAccounts.workspaceId, 'ws1'));
    expect(holds.length).toBeGreaterThan(0);
    expect(holds.every((r) => r.hold === null)).toBe(true);
    if (prior === undefined) delete process.env.TALYN_TOKEN_KEY;
    else process.env.TALYN_TOKEN_KEY = prior;
    // And the note says what actually happened.
    const note = String((t.metadata.quotaFailover as { note?: string }).note);
    expect(note).toContain('not a spent subscription');
    expect(note).not.toContain('exhausted');
  });

  it('falls through to PostHog Code when the fleet has no other agent', async () => {
    await connectAgents(db, ['claude']);
    expect(await run()).toBe(true);

    const t = await task();
    expect(t.status).toBe('queued');
    expect(t.assignedEnvironmentId).toBe('ph1');
    // The model is LEFT ALONE on a provider hop — PostHog Code's executor
    // already drops a fleet model id it does not accept.
    expect(t.metadata.model).toBe('claude-sonnet-5');
    expect(t.metadata.quotaFailover).toMatchObject({ movedTo: 'PostHog Code' });
  });

  describe('with PostHog Code retired', () => {
    afterEach(() => {
      delete process.env.POSTHOG_CODE_RETIRED;
      resetFeatureFlagsForTests();
    });

    function retire(value: 'true' | 'false' | 'unset') {
      if (value === 'unset') delete process.env.POSTHOG_CODE_RETIRED;
      else process.env.POSTHOG_CODE_RETIRED = value;
      resetFeatureFlagsForTests();
    }

    it('stops at the fleet with the flag unset, because the fallback is on', async () => {
      retire('unset');
      await connectAgents(db, ['claude']);
      expect(await run()).toBe(false);
      expect((await task()).assignedEnvironmentId).toBe('fleet1');
    });

    it('still moves to the other fleet agent', async () => {
      retire('true');
      await connectAgents(db, ['claude', 'codex']);
      expect(await run()).toBe(true);
      expect((await task()).assignedEnvironmentId).toBe('fleet1');
    });

    it.each(['selfhosted', 'posthog_code', 'ask'])(
      'stops at the fleet with no hop to PostHog Code (default %s)',
      async (pinned) => {
        retire('true');
        await db
          .update(workspacesTable)
          .set({ settings: { defaultCloudProvider: pinned } })
          .where(eq(workspacesTable.id, 'ws1'));
        await connectAgents(db, ['claude']);
        expect(await run()).toBe(false);
        const t = await task();
        expect(t.status).toBe('failed');
        expect(t.assignedEnvironmentId).toBe('fleet1');
      },
    );

    it('falls through to PostHog Code as today when the flag is off', async () => {
      retire('false');
      await connectAgents(db, ['claude']);
      expect(await run()).toBe(true);
      expect((await task()).assignedEnvironmentId).toBe('ph1');
    });
  });

  it('skips a fleet agent that needs reconnecting rather than dying on it twice', async () => {
    await connectAgents(db, ['claude', 'codex'], { reauth: ['codex'] });
    expect(await run()).toBe(true);
    expect((await task()).assignedEnvironmentId).toBe('ph1');
  });

  it('bumps runAttempt, or the fleet hands back the sandbox that just died', async () => {
    await connectAgents(db, ['claude', 'codex']);
    await run();
    expect((await task()).metadata.runAttempt).toBe(2);
  });

  it('clears the finished run handles so dispatch starts a fresh one', async () => {
    await connectAgents(db, ['claude', 'codex']);
    await run();
    expect((await task()).metadata.cloudTask).toBeUndefined();
  });

  it('leaves result NULL on a move — a re-queued task must not paint as failed', async () => {
    await connectAgents(db, ['claude', 'codex']);
    await run();
    const t = await task();
    // The task detail renders any `result.success === false` as a red "Task
    // failed" banner whatever the status says. A task that moved has not
    // failed, so the note lives on the metadata instead.
    expect(t.result).toBeNull();
    expect(String((t.metadata.quotaFailover as { note?: string }).note)).toContain(
      'usage was exhausted',
    );
  });

  it('drops the dead run\'s transcript, so it is not read as the new run\'s output', async () => {
    await connectAgents(db, ['claude', 'codex']);
    await db
      .update(tasksTable)
      .set({ transcript: [{ type: 'assistant', text: 'from the run that ran out' }] })
      .where(eq(tasksTable.id, 't1'));
    await run();
    const rows = await db
      .select({ transcript: tasksTable.transcript })
      .from(tasksTable)
      .where(eq(tasksTable.id, 't1'))
      .limit(1);
    expect(rows[0]?.transcript).toBeNull();
  });

  it('never re-tries a hop already spent on this run', async () => {
    await connectAgents(db, ['claude', 'codex']);
    // Claude ran out, moved to Codex...
    expect(await run('claude')).toBe(true);
    // ...and Codex ran out too. The only place left is PostHog Code.
    expect(await run('codex')).toBe(true);
    const t = await task();
    expect(t.assignedEnvironmentId).toBe('ph1');
    expect(t.metadata.quotaFailover).toMatchObject({
      tried: ['fleet:claude', 'fleet:codex', 'posthog_code'],
    });
  });

  it('settles failed — not needs_human — when there is nowhere left to go', async () => {
    await connectAgents(db, ['claude']);
    await db.delete(environmentsTable).where(eq(environmentsTable.id, 'ph1'));
    expect(await run()).toBe(false);

    const t = await task();
    // `failed`, deliberately: needs_human means the AGENT stopped and handed
    // back a judgement call. This run never started.
    expect(t.status).toBe('failed');
    expect(t.result?.summary).toContain('Claude usage is exhausted');
    expect(t.result?.summary).toContain('Add usage');
  });

  /**
   * The hop's MODEL. Observed 2026-09-21: a workspace whose Codex model was
   * gpt-5.6-sol watched every Claude-exhausted run land on gpt-5.6-terra, the
   * shipped default. The vendor change is forced; the model within that vendor
   * is still the workspace's choice.
   */
  it("hops onto the workspace's own model for the agent it moves to", async () => {
    await connectAgents(db, ['claude', 'codex']);
    await db
      .update(workspacesTable)
      .set({ settings: { fleetModels: { claude: 'claude-opus-5', codex: 'gpt-6.1-sol' } } })
      .where(eq(workspacesTable.id, 'ws1'));

    expect(await run()).toBe(true);

    expect((await task()).metadata.model).toBe('gpt-6.1-sol');
  });

  it('hops onto the shipped default when the workspace chose nothing', async () => {
    await connectAgents(db, ['claude', 'codex']);
    expect(await run()).toBe(true);
    expect((await task()).metadata.model).toBe('gpt-6.1-terra');
  });

  it('leaves the workspace default model alone — a spent quota is not a preference', async () => {
    await connectAgents(db, ['claude', 'codex']);
    await run();
    const rows = await db
      .select({ settings: workspacesTable.settings })
      .from(workspacesTable)
      .where(eq(workspacesTable.id, 'ws1'))
      .limit(1);
    const settings = (rows[0]?.settings ?? {}) as Record<string, unknown>;
    expect(settings.fleetModel).toBeUndefined();
    expect(settings.fleetModels).toBeUndefined();
  });

  /**
   * The hold is what makes this worth having. Without it every task pays the
   * same discovery cost — boot a microVM, make one API call, be refused — and
   * a loop firing hourly pays it all day.
   */
  describe('the hold it leaves behind', () => {
    it('records the exhausted agent durably, on the integration row', async () => {
      await connectAgents(db, ['claude', 'codex']);
      await run('claude');
      expect(await heldBackAgents('ws1')).toHaveProperty('claude');
    });

    it('keeps the vendor sentence on the record, for the card and for debugging', async () => {
      await connectAgents(db, ['claude', 'codex']);
      await run('claude');
      const held = await heldBackAgents('ws1');
      expect(held.claude?.detail).toContain('out of extra usage');
      // Anthropic named no reset in this one, so none is stored — the probe
      // window answers instead. Inventing a resetsAt here is the mistake the
      // parser exists to avoid.
      expect(held.claude?.resetsAt).toBeUndefined();
    });

    it('stores the vendor\'s reset when it named one', async () => {
      await connectAgents(db, ['claude', 'codex']);
      await failoverExhaustedRun({
        taskId: 't1',
        workspaceId: 'ws1',
        exhausted: 'claude',
        detail: 'insufficient_quota {"resetsAt":"2099-01-01T00:00:00.000Z"}',
      });
      expect((await heldBackAgents('ws1')).claude?.resetsAt).toBe('2099-01-01T00:00:00.000Z');
    });

    it('skips an agent another task already found spent, rather than buying one more refusal', async () => {
      await connectAgents(db, ['claude', 'codex']);
      // An earlier task discovered Codex was spent.
      await failoverExhaustedRun({
        taskId: 't1',
        workspaceId: 'ws1',
        exhausted: 'codex',
        detail: 'insufficient_quota',
      });
      // This one runs out of Claude. Codex is connected and untried ON THIS
      // RUN, but it is held back for the workspace — so the hop is PostHog
      // Code, not a second refusal.
      await db
        .update(tasksTable)
        .set({ metadata: { model: 'claude-sonnet-5', runAttempt: 1 } })
        .where(eq(tasksTable.id, 't1'));
      expect(await run('claude')).toBe(true);
      expect((await task()).assignedEnvironmentId).toBe('ph1');
    });

    it('is cleared on demand, and clearing an agent that was never held is a no-op', async () => {
      await connectAgents(db, ['claude', 'codex']);
      await run('claude');
      await clearExhaustedAgent('ws1', 'claude');
      expect(await heldBackAgents('ws1')).toEqual({});
      // Idempotent — the success path calls this on every completed run.
      await clearExhaustedAgent('ws1', 'claude');
      expect(await heldBackAgents('ws1')).toEqual({});
    });

    it('clears only the named agent, leaving the other hold standing', async () => {
      await connectAgents(db, ['claude', 'codex']);
      await run('claude');
      await failoverExhaustedRun({
        taskId: 't1',
        workspaceId: 'ws1',
        exhausted: 'codex',
        detail: 'insufficient_quota',
      });
      await clearExhaustedAgent('ws1', 'claude');
      const held = await heldBackAgents('ws1');
      expect(held.claude).toBeUndefined();
      expect(held.codex).toBeDefined();
    });

    it('stops reporting a hold once its probe window has elapsed', async () => {
      await connectAgents(db, ['claude', 'codex']);
      await run('claude');
      const later = new Date(Date.now() + 6 * 60 * 60 * 1000);
      expect(await heldBackAgents('ws1', later)).toEqual({});
    });
  });

  it('is a no-op for a task that no longer exists', async () => {
    await connectAgents(db, ['claude', 'codex']);
    await db.delete(tasksTable).where(eq(tasksTable.id, 't1'));
    expect(
      await failoverExhaustedRun({
        taskId: 't1',
        workspaceId: 'ws1',
        exhausted: 'claude',
        detail: DETAIL,
      }),
    ).toBe(false);
  });
});
