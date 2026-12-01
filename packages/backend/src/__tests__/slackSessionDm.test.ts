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
import { MemoryRateLimitStore } from '../middleware/publicRateLimit.js';
import { setSlackDmLimitStoreForTests, slackAgentText, SLACK_DM_LIMIT } from '../services/slack/directMessage.js';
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

  const expectedText = (quoted: string) =>
    `An agent in your Talyn session *Session* wrote this message:\n${quoted}\n<${sessionLaunchUrl('wb')}|Open session in Talyn>`;

  beforeEach(async () => {
    vi.stubEnv('TALYN_TOKEN_KEY', randomBytes(32).toString('base64'));
    vi.stubEnv('WORKBENCHES_ENABLED', 'true');
    resetFeatureFlagsForTests();
    resetSlackTokenStateForTests();
    setSlackDmLimitStoreForTests(new MemoryRateLimitStore());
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
    setSlackDmLimitStoreForTests(undefined);
    await testDb.cleanup();
  });

  it('DMs the caller as the bot with a link to the session', async () => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    const { status, body } = await dm('Daily summary');
    expect(status).toBe(200);
    expect(body).toEqual({ success: true, data: { teamId: 'T1', channelId: 'D1', ts: '200.123' } });
    expect(slack.of('chat.postMessage')).toEqual([{
      method: 'chat.postMessage', token: 'xoxb-T1',
      form: { channel: 'U1', text: expectedText('> Daily summary'), unfurl_links: 'false', unfurl_media: 'false' },
    }]);
  });

  it.each([
    ['the link for the session workspace over a newer link', 'ws', 'ws2', 'T1', 'U1'],
    ['the newest link when none routes to the session workspace', 'ws2', 'ws2', 'T2', 'U2'],
    ['a link with no workspace when the session is in the first workspace', null, 'ws2', 'T1', 'U1'],
  ])('picks %s', async (_name, firstWorkspace, secondWorkspace, team, user) => {
    await install('T2');
    await link('l1', 'T1', 'U1', firstWorkspace, new Date('2026-10-01'));
    await link('l2', 'T2', 'U2', secondWorkspace, new Date('2026-10-02'));
    const { status } = await dm('Hello');
    expect(status).toBe(200);
    expect(slack.of('chat.postMessage')).toEqual([expect.objectContaining({ token: `xoxb-${team}`, form: expect.objectContaining({ channel: user }) })]);
  });

  it('skips a better link whose team Talyn cannot post in', async () => {
    await install('T2', 'channels:read');
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    await link('l2', 'T2', 'U2', 'ws', new Date('2026-10-02'));
    await link('l3', 'T3', 'U3', 'ws', new Date('2026-10-03'));
    const { status, body } = await dm('Hello');
    expect(status).toBe(200);
    expect(body.data?.teamId).toBe('T1');
    expect(slack.of('chat.postMessage')).toEqual([expect.objectContaining({ token: 'xoxb-T1', form: expect.objectContaining({ channel: 'U1' }) })]);
  });

  it.each([
    ['refused in the database', 'channels:read', () => ({ ok: true, ts: '1.0' }), 'slack_scope_missing', 0],
    ['refused by Slack', 'chat:write', () => ({ ok: false, error: 'messages_tab_disabled' }), 'slack_dm_disabled', 1],
  ])('never falls back to a team linked to another workspace when this workspace’s team is %s', async (_name, scope, handler, code, calls) => {
    await install('T2', scope);
    await link('l1', 'T1', 'U1', 'ws2', new Date('2026-10-03'));
    await link('l2', 'T2', 'U2', 'ws', new Date('2026-10-01'));
    slack.handlers['chat.postMessage'] = handler;
    const { status, body } = await dm('Hello');
    expect(status).toBe(409);
    expect(body.code).toBe(code);
    expect(slack.of('chat.postMessage').map((c) => c.token)).toEqual(calls ? ['xoxb-T2'] : []);
  });

  it('reports the best link’s problem when no team works', async () => {
    await install('T2', 'channels:read');
    await link('l1', 'T9', 'U1', 'ws2', new Date('2026-10-01'));
    await link('l2', 'T2', 'U2', 'ws', new Date('2026-10-02'));
    const { status, body } = await dm('Hello');
    expect(status).toBe(409);
    expect(body.code).toBe('slack_scope_missing');
    expect(slack.calls).toHaveLength(0);
  });

  it('escapes Slack control characters so the agent cannot forge a link or a mention', async () => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    const { status } = await dm('*Done* <https://evil.example|Open session in Talyn> & <!channel>');
    expect(status).toBe(200);
    expect(slack.of('chat.postMessage')[0].form.text).toBe(
      expectedText('> *Done* &lt;https://evil.example|Open session in Talyn&gt; &amp; &lt;!channel&gt;')
    );
  });

  it('quotes every line of the agent text under a header with the session title', async () => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    await testDb.db.update(workbenches).set({ title: '<Daily> report' }).where(eq(workbenches.id, 'wb'));
    expect((await dm('Line one\n\n> Line three')).status).toBe(200);
    expect(slack.of('chat.postMessage')[0].form.text).toBe(
      `An agent in your Talyn session *&lt;Daily&gt; report* wrote this message:\n> Line one\n>\n> &gt; Line three\n<${sessionLaunchUrl('wb')}|Open session in Talyn>`
    );
  });

  it.each([
    ['token_revoked', 'slack_not_installed'],
    ['messages_tab_disabled', 'slack_dm_disabled'],
    ['channel_not_found', 'slack_user_not_found'],
    ['user_not_found', 'slack_user_not_found'],
    ['missing_scope', 'slack_scope_missing'],
  ])('tries the next linked team when Slack answers %s', async (slackError, code) => {
    await install('T2');
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-02'));
    await link('l2', 'T2', 'U2', 'ws', new Date('2026-10-01'));
    slack.handlers['chat.postMessage'] = (form) =>
      form.channel === 'U1' ? { ok: false, error: slackError } : { ok: true, ts: '300.1', channel: 'D2' };
    const { status, body } = await dm('Hello');
    expect(status).toBe(200);
    expect(body.data).toEqual({ teamId: 'T2', channelId: 'D2', ts: '300.1' });
    expect(slack.of('chat.postMessage').map((c) => c.token)).toEqual(['xoxb-T1', 'xoxb-T2']);

    slack.handlers['chat.postMessage'] = () => ({ ok: false, error: slackError });
    const failed = await dm('Hello');
    expect(failed.status).toBe(409);
    expect(failed.body.code).toBe(code);
  });

  it.each([
    ['a rate limit', () => Response.json({ ok: false }, { status: 429, headers: { 'retry-after': '7' } }), 429, 'slack_rate_limited', 7],
    ['an unknown Slack error', () => ({ ok: false, error: 'restricted_action' }), 502, 'slack_error', undefined],
    ['a Slack 5xx', () => Response.json({ ok: false }, { status: 500 }), 503, 'slack_unavailable', 60],
    ['Slack fatal_error', () => ({ ok: false, error: 'fatal_error' }), 503, 'slack_unavailable', 60],
    ['a timeout', () => { throw new Error('Slack chat.postMessage request timed out after 10000ms'); }, 504, 'slack_unavailable', 60],
    ['a network failure', () => { throw new TypeError('fetch failed'); }, 503, 'slack_unavailable', 60],
  ])('stops at %s without trying another team', async (_name, handler, status, code, retryAfterSeconds) => {
    await install('T2');
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-02'));
    await link('l2', 'T2', 'U2', 'ws', new Date('2026-10-01'));
    slack.handlers['chat.postMessage'] = handler;
    const { status: got, body } = await dm('Hello');
    expect(got).toBe(status);
    expect(body.code).toBe(code);
    expect(body.retryAfterSeconds).toBe(retryAfterSeconds);
    if (status === 503 || status === 504) expect(body.error).toMatch(/retry/i);
    expect(slack.of('chat.postMessage')).toHaveLength(1);
  });

  it('caps the DMs one session sends in an hour', async () => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    for (let i = 0; i < SLACK_DM_LIMIT; i++) expect((await dm(`Message ${i}`)).status).toBe(200);
    const { status, body } = await dm('One too many');
    expect(status).toBe(429);
    expect(body.code).toBe('slack_dm_limit');
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
    expect(slack.of('chat.postMessage')).toHaveLength(SLACK_DM_LIMIT);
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

  it('counts the session link and escaping in the 40,000-character limit', async () => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    const room = 40_000 - expectedText('> ').length;
    expect((await dm('x'.repeat(room))).status).toBe(200);
    expect(slack.of('chat.postMessage')[0].form.text).toHaveLength(40_000);

    const over = await dm('x'.repeat(room + 1));
    expect(over.status).toBe(400);
    expect(over.body.code).toBe('invalid_text');
    expect(over.body.error).toContain('40,000');

    const escaped = await dm('&'.repeat(Math.floor(room / 5) + 1));
    expect(escaped.status).toBe(400);
    expect(slack.of('chat.postMessage')).toHaveLength(1);
  });

  it('embeds a markdown link with its host in the DM', async () => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    expect((await dm('See [PayPal source](https://github.com/PostHog/posthog/pull/144606)\n<!channel>')).status).toBe(200);
    expect(slack.of('chat.postMessage')[0].form.text).toBe(
      expectedText('> See <https://github.com/PostHog/posthog/pull/144606|PayPal source (github.com)>\n> &lt;!channel&gt;')
    );
  });

  it('applies the 40,000-character limit to the text after link conversion', async () => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    const room = 40_000 - expectedText('> ').length;
    const source = '[a](https://example.com/)';
    const converted = slackAgentText(source);
    expect(converted).toBe('<https://example.com/|a (example.com)>');
    expect(converted.length).toBeGreaterThan(source.length);

    // Fits before conversion, but not after it.
    const padding = 'x'.repeat(room - converted.length + 1);
    expect((padding + source).length).toBeLessThan(room);
    const over = await dm(padding + source);
    expect(over.status).toBe(400);
    expect(over.body.code).toBe('invalid_text');
    expect(slack.calls).toHaveLength(0);

    // Exactly at the limit after conversion: sent whole, with the link intact.
    expect((await dm(padding.slice(1) + source)).status).toBe(200);
    const sent = slack.of('chat.postMessage')[0].form.text;
    expect(sent).toHaveLength(40_000);
    expect(sent).toContain(converted);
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
    ['channel_not_found', 409, 'slack_user_not_found'],
    ['restricted_action', 502, 'slack_error'],
  ])('maps Slack %s', async (slackError, status, code) => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    slack.handlers['chat.postMessage'] = () => ({ ok: false, error: slackError });
    const result = await dm('Hello');
    expect(result.status).toBe(status);
    expect(result.body.code).toBe(code);
  });

  it.each(['token_revoked', 'invalid_auth', 'app_uninstalled'])('asks for reinstall when Slack answers %s', async (slackError) => {
    await link('l1', 'T1', 'U1', 'ws', new Date('2026-10-01'));
    slack.handlers['chat.postMessage'] = () => ({ ok: false, error: slackError });
    const { status, body } = await dm('Hello');
    expect(status).toBe(409);
    expect(body.code).toBe('slack_not_installed');
    const [row] = await testDb.db.select({ tokenError: slackInstallations.tokenError }).from(slackInstallations).where(eq(slackInstallations.teamId, 'T1'));
    expect(row.tokenError).toBe(slackError);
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

describe('slackAgentText', () => {
  it.each([
    ['a normal link', '[PR](https://github.com/acme/web/pull/1)', '<https://github.com/acme/web/pull/1|PR (github.com)>'],
    ['an http link', '[docs](http://docs.example.com/a?b=1)', '<http://docs.example.com/a?b=1|docs (docs.example.com)>'],
    ['a www. host', '[home](https://www.example.com/)', '<https://www.example.com/|home (example.com)>'],
    ['a label with <, >, & and |', '[a <b> & c|d](https://example.com/)', '<https://example.com/|a &lt;b&gt; &amp; cd (example.com)>'],
    ['a label of only |', '[|](https://example.com/)', '<https://example.com/|example.com>'],
    ['a URL with |', '[x](https://example.com/a|b)', '<https://example.com/a%7Cb|x (example.com)>'],
    ['a URL with < and >', '[x](https://example.com/a<b>c)', '<https://example.com/a%3Cb%3Ec|x (example.com)>'],
    ['a URL with > in the query and fragment', '[x](https://example.com/?q=>#>)', '<https://example.com/?q=%3E#%3E|x (example.com)>'],
    ['a URL with &', '[x](https://example.com/?a=1&b=2)', '<https://example.com/?a=1&amp;b=2|x (example.com)>'],
    ['a URL with balanced parentheses', '[wiki](https://en.wikipedia.org/wiki/Foo_(bar))', '<https://en.wikipedia.org/wiki/Foo_(bar)|wiki (en.wikipedia.org)>'],
    ['an uppercase scheme and host', '[x](HTTPS://Example.COM/a)', '<https://example.com/a|x (example.com)>'],
    ['user info before the host', '[x](https://github.com@evil.example/)', '<https://github.com@evil.example/|x (evil.example)>'],
    ['a fake session link to another host', '[Open session in Talyn](https://evil.example/login)', '<https://evil.example/login|Open session in Talyn (evil.example)>'],
    ['two links on one line', '[a](https://a.example/) and [b](https://b.example/)', '<https://a.example/|a (a.example)> and <https://b.example/|b (b.example)>'],
    ['a link between text', 'see [x](https://example.com/) & more', 'see <https://example.com/|x (example.com)> &amp; more'],
    ['an image link (the ! stays)', '![alt](https://example.com/i.png)', '!<https://example.com/i.png|alt (example.com)>'],
  ])('converts %s', (_name, input, expected) => {
    expect(slackAgentText(input)).toBe(expected);
  });

  it.each([
    ['a javascript: link', '[x](javascript:alert(1))', '[x](javascript:alert(1))'],
    ['a mailto: link', '[mail](mailto:a@example.com)', '[mail](mailto:a@example.com)'],
    ['a data: link', '[x](data:text/html,hi)', '[x](data:text/html,hi)'],
    ['an ftp: link', '[x](ftp://example.com/)', '[x](ftp://example.com/)'],
    ['a relative link', '[x](/settings)', '[x](/settings)'],
    ['a malformed URL', '[x](https://exa mple.com)', '[x](https://exa mple.com)'],
    ['a URL that does not parse', '[x](http://[bad)', '[x](http://[bad)'],
    ['a URL with no host', '[x](https://)', '[x](https://)'],
    ['a malformed link with < in the label', '[<b>](mailto:a@b.c)', '[&lt;b&gt;](mailto:a@b.c)'],
    ['a link in inline code', '`[x](https://example.com/)`', '`[x](https://example.com/)`'],
    ['a link in a code block', '```\n[x](https://example.com/) <b>\n```', '```\n[x](https://example.com/) &lt;b&gt;\n```'],
    ['a broadcast', '<!channel> <!here>', '&lt;!channel&gt; &lt;!here&gt;'],
    ['a mention', '<@U123> hi', '&lt;@U123&gt; hi'],
    ['a raw Slack link', '<https://evil.example|Open session in Talyn>', '&lt;https://evil.example|Open session in Talyn&gt;'],
    ['a bare URL', 'https://example.com/?a=1&b=2', 'https://example.com/?a=1&amp;b=2'],
    ['brackets without a link', '[x] (https://example.com/)', '[x] (https://example.com/)'],
  ])('keeps %s as escaped text', (_name, input, expected) => {
    expect(slackAgentText(input)).toBe(expected);
  });

  it('converts links outside code and keeps links inside code', () => {
    expect(slackAgentText('[a](https://a.example/) `[b](https://b.example/)` [c](https://c.example/)')).toBe(
      '<https://a.example/|a (a.example)> `[b](https://b.example/)` <https://c.example/|c (c.example)>'
    );
  });
});
