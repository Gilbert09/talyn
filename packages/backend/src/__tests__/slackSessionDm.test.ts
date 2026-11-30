import { randomBytes } from 'node:crypto';
import type { Request } from 'express';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedUser } from './helpers/testDb.js';
import { FakeSlack } from './helpers/fakeSlack.js';
import { invokeRoute } from './helpers/invokeRoute.js';
import { slackInstallations, slackUserLinks, workbenches, workspaces } from '../db/schema.js';
import { workbenchBackgroundRoutes } from '../routes/workbenchBackground.js';
import { resetFeatureFlagsForTests } from '../services/featureFlags.js';
import { resetSlackTokenStateForTests } from '../services/slack/tokens.js';
import { sessionLaunchUrl } from '../services/webApp.js';
import { encryptString } from '../services/tokenCrypto.js';

type DmBody = {
  success: boolean;
  data?: { teamId: string; channelId: string; ts: string };
  error?: string;
  code?: string;
  retryAfterSeconds?: number;
};

describe('session Slack DM', () => {
  let testDb: Awaited<ReturnType<typeof createTestDb>>;
  let slack: FakeSlack;

  async function install(teamId: string, scope = 'chat:write') {
    await testDb.db.insert(slackInstallations).values({
      teamId, appId: 'A1', botUserId: 'UBOT', scope,
      accessTokenEnc: encryptString(`xoxb-${teamId}`), installedByUserId: 'owner',
    });
  }

  async function link(id: string, teamId: string, slackUserId: string, workspaceId: string | null, updatedAt: Date, userId = 'owner') {
    await testDb.db.insert(slackUserLinks).values({ id, teamId, slackUserId, userId, workspaceId, updatedAt });
  }

  async function dm(text: unknown, user = 'owner') {
    const req = { params: { id: 'wb' }, body: { text }, user: { id: user } } as unknown as Request;
    return invokeRoute<DmBody>(workbenchBackgroundRoutes(), 'POST', '/:id/slack-dm', req);
  }

  const expectedText = (text: string) => `${text}\n<${sessionLaunchUrl('wb')}|Open session in Talyn>`;

  beforeEach(async () => {
    vi.stubEnv('TALYN_TOKEN_KEY', randomBytes(32).toString('base64'));
    vi.stubEnv('WORKBENCHES_ENABLED', 'true');
    resetFeatureFlagsForTests();
    resetSlackTokenStateForTests();
    testDb = await createTestDb();
    await seedUser(testDb.db, { id: 'owner', email: 'owner@example.test' });
    await seedUser(testDb.db, { id: 'other', email: 'other@example.test' });
    await testDb.db.insert(workspaces).values({ id: 'ws', name: 'Workspace', ownerId: 'owner' });
    await testDb.db.insert(workspaces).values({ id: 'ws2', name: 'Other workspace', ownerId: 'owner' });
    await testDb.db.insert(workbenches).values({
      id: 'wb', workspaceId: 'ws', repoFullName: 'acme/web', branch: 'main',
      baseBranch: 'main', name: 'Session', runtime: 'sandbox', agent: 'claude', status: 'ready',
    });
    await install('T1');
    slack = new FakeSlack().install();
    slack.handlers['chat.postMessage'] = () => ({ ok: true, ts: '200.123', channel: 'D1' });
  });

  afterEach(async () => {
    slack.uninstall();
    vi.unstubAllEnvs();
    resetFeatureFlagsForTests();
    resetSlackTokenStateForTests();
    await testDb.cleanup();
  });

  it('DMs the caller as the bot with a link to the session', async () => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    const { status, body } = await dm('Daily summary');
    expect(status).toBe(200);
    expect(body).toEqual({ success: true, data: { teamId: 'T1', channelId: 'D1', ts: '200.123' } });
    expect(slack.of('chat.postMessage')).toEqual([{
      method: 'chat.postMessage', token: 'xoxb-T1',
      form: { channel: 'U1', text: expectedText('Daily summary') },
    }]);
  });

  it.each([
    ['the link for the session workspace over a newer link', 'ws', 'ws2', 'T1', 'U1'],
    ['the newest link when none routes to the session workspace', 'ws2', null, 'T2', 'U2'],
  ])('picks %s', async (_name, firstWorkspace, secondWorkspace, team, user) => {
    await install('T2');
    await link('l1', 'T1', 'U1', firstWorkspace, new Date('2026-10-01'));
    await link('l2', 'T2', 'U2', secondWorkspace, new Date('2026-10-02'));
    const { status } = await dm('Hello');
    expect(status).toBe(200);
    expect(slack.of('chat.postMessage')).toEqual([expect.objectContaining({ token: `xoxb-${team}`, form: expect.objectContaining({ channel: user }) })]);
  });

  it('never DMs another user’s Slack account', async () => {
    await link('l-other', 'T1', 'UOTHER', 'ws', new Date('2026-10-01'), 'other');
    const { status, body } = await dm('Hello');
    expect(status).toBe(409);
    expect(body.code).toBe('slack_not_linked');
    expect(body.error).toContain('Link Slack');
    expect(slack.calls).toHaveLength(0);
  });

  it.each([
    ['empty', ''],
    ['whitespace', '  \n  '],
    ['missing', undefined],
    ['a number', 42],
    ['over 40,000 characters', 'x'.repeat(40_001)],
  ])('refuses %s text', async (_name, text) => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    const { status, body } = await dm(text);
    expect(status).toBe(400);
    expect(body.code).toBe('invalid_text');
    expect(slack.calls).toHaveLength(0);
  });

  it('accepts exactly 40,000 characters', async () => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    const { status } = await dm('x'.repeat(40_000));
    expect(status).toBe(200);
  });

  it('refuses when the linked team no longer has the app', async () => {
    await link('l1', 'T9', 'U1', 'ws', new Date('2026-10-01'));
    const { status, body } = await dm('Hello');
    expect(status).toBe(409);
    expect(body.code).toBe('slack_not_installed');
    expect(slack.calls).toHaveLength(0);
  });

  it('asks for reinstall when chat:write is absent', async () => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    await testDb.db.update(slackInstallations).set({ scope: 'channels:read' }).where(eq(slackInstallations.teamId, 'T1'));
    const { status, body } = await dm('Hello');
    expect(status).toBe(409);
    expect(body.code).toBe('slack_scope_missing');
    expect(slack.calls).toHaveLength(0);
  });

  it.each([
    ['missing_scope', 409, 'slack_scope_missing'],
    ['messages_tab_disabled', 409, 'slack_dm_disabled'],
    ['channel_not_found', 502, 'slack_error'],
  ])('maps Slack %s', async (slackError, status, code) => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    slack.handlers['chat.postMessage'] = () => ({ ok: false, error: slackError });
    const result = await dm('Hello');
    expect(result.status).toBe(status);
    expect(result.body.code).toBe(code);
  });

  it('refuses when the bot token is dead', async () => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    await testDb.db.update(slackInstallations).set({ accessTokenEnc: null, tokenError: 'token_revoked' }).where(eq(slackInstallations.teamId, 'T1'));
    const { status, body } = await dm('Hello');
    expect(status).toBe(409);
    expect(body.code).toBe('slack_not_installed');
    expect(slack.calls).toHaveLength(0);
  });

  it('reports Slack rate limits with retry seconds', async () => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    slack.handlers['chat.postMessage'] = () => Response.json({ ok: false }, { status: 429, headers: { 'retry-after': '7' } });
    const { status, body } = await dm('Hello');
    expect(status).toBe(429);
    expect(body.code).toBe('slack_rate_limited');
    expect(body.retryAfterSeconds).toBe(7);
  });

  it('hides another owner’s session', async () => {
    await link('l-other', 'T1', 'UOTHER', 'ws', new Date('2026-10-01'), 'other');
    const { status } = await dm('Hello', 'other');
    expect(status).toBe(404);
    expect(slack.calls).toHaveLength(0);
  });
});
