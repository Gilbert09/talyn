import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'http';
import { AddressInfo } from 'net';
import { eq, and } from 'drizzle-orm';
import { ClaudeOAuthError, ClaudeReauthRequiredError } from '../../services/selfHosted/claudeOauth.js';
import { cloudProviderRoutes, extendPendingClaudeAuth } from '../../routes/cloudProviders.js';
import { apiErrorHandler } from '../../routes/index.js';
import { wrapAsyncRoutes } from '../../middleware/asyncHandler.js';
import { requireAuth, internalProxyHeaders } from '../../middleware/auth.js';
import { createTestDb, seedUser, TEST_USER_ID } from '../helpers/testDb.js';
import { decryptString } from '../../services/tokenCrypto.js';
import type { Database } from '../../db/client.js';
import {
  workspaces as workspacesTable,
  integrations as integrationsTable,
} from '../../db/schema.js';

/**
 * The Claude sign-in's two legs, against a workspace that has NEVER connected
 * anything to the fleet.
 *
 * That is the case the flow shipped broken in, and the one nobody could have
 * hit while the fleet was allow-listed: every allow-listed workspace had been
 * set up by hand and already had a `selfhosted` integration row. Releasing the
 * fleet to everybody made "no row yet" the NORMAL state for a new user, and the
 * authorize leg's write was a silent no-op without one — so `/complete` looked
 * for a pending sign-in that had never been stored and answered "this one was
 * not found", forever, on every retry.
 *
 * Disconnecting deletes the row outright (`removeSelfHostedCredentials`), so
 * this is also the disconnect-then-reconnect path, for an existing user.
 */

// Real AES key for the PKCE verifier at rest; the routes encrypt it before it
// touches the row. Production sets this, which is why the encryption half of
// this flow was never the broken part.
const savedTokenKey = process.env.TALYN_TOKEN_KEY;

const headers = {
  ...internalProxyHeaders(TEST_USER_ID),
  'content-type': 'application/json',
};

vi.mock('../../services/cloudProviders/fleetAccess.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  workspaceMayUseFleet: async () => true,
  fleetRefusalReason: () => 'fleet off',
}));
const { capture, agentConnected, exchange } = vi.hoisted(() => ({
  capture: vi.fn(),
  agentConnected: vi.fn(),
  exchange: vi.fn(),
}));
vi.mock('../../services/analytics.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  captureWorkspaceEvent: capture,
  captureAgentConnected: agentConnected,
}));
vi.mock('../../services/selfHosted/claudeOauth.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  exchangeCode: exchange,
}));

async function makeServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use('/cloud-providers', requireAuth, wrapAsyncRoutes(cloudProviderRoutes()));
  app.use(apiErrorHandler);
  const server: Server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((res) => {
        server.closeAllConnections();
        server.close(() => res());
      }),
  };
}

describe('Claude sign-in on a workspace with no fleet integration row', () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let url: string;
  let close: () => Promise<void>;

  beforeEach(async () => {
    process.env.TALYN_TOKEN_KEY = Buffer.alloc(32, 7).toString('base64');
    capture.mockReset();
    agentConnected.mockReset();
    exchange.mockReset();
    exchange.mockRejectedValue(new Error('test token exchange failed'));
    ({ db, cleanup } = await createTestDb());
    await seedUser(db);
    await db.insert(workspacesTable).values({
      id: 'ws1',
      ownerId: TEST_USER_ID,
      name: 'ws1',
      settings: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    ({ url, close } = await makeServer());
  });

  afterEach(async () => {
    await close();
    await cleanup();
    if (savedTokenKey === undefined) delete process.env.TALYN_TOKEN_KEY;
    else process.env.TALYN_TOKEN_KEY = savedTokenKey;
  });

  async function integrationRow() {
    const rows = await db
      .select({ config: integrationsTable.config, enabled: integrationsTable.enabled })
      .from(integrationsTable)
      .where(
        and(
          eq(integrationsTable.workspaceId, 'ws1'),
          eq(integrationsTable.type, 'selfhosted'),
        ),
      )
      .limit(1);
    return rows[0];
  }

  it('starts with no integration row at all — the state a new user is in', async () => {
    expect(await integrationRow()).toBeUndefined();
  });

  it('PERSISTS the pending sign-in, creating the row if there is none', async () => {
    const res = await fetch(`${url}/cloud-providers/selfhosted/claude/authorize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: 'ws1' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { url: string } };
    expect(body.data.url).toContain('claude.com/cai/oauth/authorize');

    // The assertion that matters. Answering 200 with an authorize URL while
    // writing nothing is exactly how this failed: the user completes a real
    // sign-in at Anthropic and comes back to a server with no memory of it.
    const row = await integrationRow();
    expect(row).toBeDefined();
    expect(row!.enabled).toBe(true);
    const pending = (row!.config as { claudePendingAuth?: { state: string } }).claudePendingAuth;
    expect(pending).toBeDefined();
    // The state in the stored row must be the one in the URL the user was sent
    // to, or `/complete` rejects their code as "a different sign-in".
    expect(new URL(body.data.url).searchParams.get('state')).toBe(pending!.state);
  });

  it('does not answer "not found" to a code from a sign-in it just started', async () => {
    await fetch(`${url}/cloud-providers/selfhosted/claude/authorize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: 'ws1' }),
    });
    const res = await fetch(`${url}/cloud-providers/selfhosted/claude/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: 'ws1', code: 'a-code-anthropic-will-reject' }),
    });
    // The exchange itself fails — there is no Anthropic here — and that is
    // fine. What must not happen is the flow claiming it never started, which
    // tells the user to do the one thing that cannot help.
    const body = (await res.json()) as { error: string };
    expect(body.error).not.toContain('was not found');
  });

  it('keeps the pending sign-in after a failed exchange, so a retry says why', async () => {
    await fetch(`${url}/cloud-providers/selfhosted/claude/authorize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: 'ws1' }),
    });
    const attempt = () =>
      fetch(`${url}/cloud-providers/selfhosted/claude/complete`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ workspaceId: 'ws1', code: 'bad-code' }),
      }).then((r) => r.json() as Promise<{ error: string }>);

    const first = await attempt();
    const second = await attempt();
    // Clearing the pending on failure turned the SECOND attempt into "this one
    // was not found" — the real reason shown once, then masked forever behind
    // an error that blames the user for a flow they did start. The pending is
    // not the code; it is the PKCE verifier, and it stays good until it expires.
    expect(second.error).not.toContain('was not found');
    expect(second.error).toBe(first.error);
  });

  describe('error codes and the claude_signin_completed event', () => {
    const authorize = () =>
      fetch(`${url}/cloud-providers/selfhosted/claude/authorize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ workspaceId: 'ws1' }),
      });
    const complete = async (body: Record<string, unknown>) => {
      const res = await fetch(`${url}/cloud-providers/selfhosted/claude/complete`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ workspaceId: 'ws1', ...body }),
      });
      return { status: res.status, body: (await res.json()) as { code?: string; error?: string; success: boolean } };
    };

    it('answers missing_input without an event (no workspace resolved yet)', async () => {
      const res = await complete({ code: '  ' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('missing_input');
      expect(capture).not.toHaveBeenCalled();
    });

    it('answers signin_not_found when nothing was started', async () => {
      const res = await complete({ code: 'abc' });
      expect(res.body.code).toBe('signin_not_found');
      expect(res.body.error).toBe('Start the Claude sign-in again — this one was not found.');
      expect(capture).toHaveBeenCalledWith('ws1', 'claude_signin_completed', {
        agent: 'claude',
        outcome: 'failed',
        code: 'signin_not_found',
      });
    });

    it('answers signin_expired for an old pending sign-in', async () => {
      await authorize();
      const row = await integrationRow();
      const config = row!.config as { claudePendingAuth: Record<string, unknown> };
      await db
        .update(integrationsTable)
        .set({ config: { ...config, claudePendingAuth: { ...config.claudePendingAuth, expiresAt: new Date(0).toISOString() } } })
        .where(and(eq(integrationsTable.workspaceId, 'ws1'), eq(integrationsTable.type, 'selfhosted')));
      const res = await complete({ code: 'abc' });
      expect(res.body.code).toBe('signin_expired');
    });

    it('answers signin_account_mismatch for a different account target', async () => {
      await authorize();
      const res = await complete({ code: 'abc', label: 'Other' });
      expect(res.body.code).toBe('signin_account_mismatch');
    });

    it('answers signin_state_mismatch for a code from another sign-in', async () => {
      await authorize();
      const res = await complete({ code: 'abc#not-the-state' });
      expect(res.body.code).toBe('signin_state_mismatch');
    });

    it.each([
      ['grant_rejected', new ClaudeReauthRequiredError('Anthropic rejected the stored sign-in')],
      ['scope_refused', new ClaudeOAuthError('came back without permission to run models', 'scope_refused')],
      ['token_exchange_failed', new ClaudeOAuthError('Claude token request failed (400): nope')],
      ['token_exchange_failed', new Error('network down')],
    ])('classifies an exchange failure as %s', async (code, err) => {
      exchange.mockRejectedValue(err);
      await authorize();
      const res = await complete({ code: 'abc' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(code);
      expect(res.body.error).toBe(err.message);
      expect(capture).toHaveBeenCalledWith('ws1', 'claude_signin_completed', { agent: 'claude', outcome: 'failed', code });
    });

    it('captures a connected outcome with no code', async () => {
      exchange.mockResolvedValue({
        accessTokenEnc: { iv: '', tag: '', data: '' },
        refreshTokenEnc: { iv: '', tag: '', data: '' },
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      await authorize();
      const res = await complete({ code: 'abc' });
      expect(res.body.success).toBe(true);
      expect(capture).toHaveBeenCalledWith('ws1', 'claude_signin_completed', { agent: 'claude', outcome: 'connected' });
    });
  });
  describe('a sign-in that survives a reload', () => {
    const authorize = (body: Record<string, unknown> = {}) =>
      fetch(`${url}/cloud-providers/selfhosted/claude/authorize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ workspaceId: 'ws1', ...body }),
      }).then(async (r) => ({ status: r.status, body: (await r.json()) as { data: { url: string; expiresAt: string; reused: boolean } } }));
    const pendingRoute = () =>
      fetch(`${url}/cloud-providers/selfhosted/claude/pending?workspaceId=ws1`, { headers })
        .then(async (r) => ({ status: r.status, text: await r.text() }));
    const complete = (code: string) =>
      fetch(`${url}/cloud-providers/selfhosted/claude/complete`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ workspaceId: 'ws1', code }),
      }).then(async (r) => ({ status: r.status, body: (await r.json()) as { code?: string; success: boolean } }));
    const stored = async () =>
      ((await integrationRow())!.config as { claudePendingAuth: { state: string; expiresAt: string; codeVerifierEnc: Parameters<typeof decryptString>[0] } }).claudePendingAuth;
    const connected = () => exchange.mockResolvedValue({
      accessTokenEnc: { iv: '', tag: '', data: '' },
      refreshTokenEnc: { iv: '', tag: '', data: '' },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    it('hands back the live sign-in on a second press, so the first tab still works', async () => {
      const first = await authorize();
      const { state } = await stored();
      const second = await authorize();
      expect(first.body.data.reused).toBe(false);
      expect(second.body.data.reused).toBe(true);
      expect(second.body.data.url).toBe(first.body.data.url);
      expect((await stored()).state).toBe(state);
      connected();
      const res = await complete(`the-code#${state}`);
      expect(res.body.success).toBe(true);
    });

    it('restarts the clock when the live sign-in is reused', async () => {
      await authorize();
      const row = await integrationRow();
      const config = row!.config as { claudePendingAuth: Record<string, unknown> };
      const soon = new Date(Date.now() + 60_000).toISOString();
      await db.update(integrationsTable)
        .set({ config: { ...config, claudePendingAuth: { ...config.claudePendingAuth, expiresAt: soon } } })
        .where(and(eq(integrationsTable.workspaceId, 'ws1'), eq(integrationsTable.type, 'selfhosted')));
      const again = await authorize();
      expect(again.body.data.reused).toBe(true);
      expect(Date.parse((await stored()).expiresAt)).toBeGreaterThan(Date.parse(soon));
    });

    it.each([
      ['restart is asked for', { restart: true }],
      ['the target changes', { newAccount: true }],
    ])('mints a new sign-in when %s', async (_name, body) => {
      const first = await authorize();
      const { state } = await stored();
      const second = await authorize(body);
      expect(second.body.data.reused).toBe(false);
      expect(second.body.data.url).not.toBe(first.body.data.url);
      expect((await stored()).state).not.toBe(state);
    });

    it('does not reuse an expired sign-in', async () => {
      await authorize();
      const row = await integrationRow();
      const config = row!.config as { claudePendingAuth: Record<string, unknown> };
      await db.update(integrationsTable)
        .set({ config: { ...config, claudePendingAuth: { ...config.claudePendingAuth, expiresAt: new Date(0).toISOString() } } })
        .where(and(eq(integrationsTable.workspaceId, 'ws1'), eq(integrationsTable.type, 'selfhosted')));
      expect((await authorize()).body.data.reused).toBe(false);
    });

    it('returns the same authorize URL again and never the verifier', async () => {
      const started = await authorize({ newAccount: true });
      const pending = await stored();
      const res = await pendingRoute();
      expect(res.status).toBe(200);
      const body = JSON.parse(res.text) as { data: { url: string; expiresAt: string; newAccount?: boolean } };
      expect(body.data.url).toBe(started.body.data.url);
      expect(body.data.newAccount).toBe(true);
      expect(res.text).not.toContain(decryptString(pending.codeVerifierEnc));
      expect(res.text).not.toMatch(/codeVerifier|"state"/);
      expect((await stored()).state).toBe(pending.state);
    });

    it.each([
      ['nothing was started', false],
      ['the sign-in expired', true],
    ])('answers signin_not_found from the pending route when %s', async (_name, expired) => {
      if (expired) {
        await authorize();
        const row = await integrationRow();
        const config = row!.config as { claudePendingAuth: Record<string, unknown> };
        await db.update(integrationsTable)
          .set({ config: { ...config, claudePendingAuth: { ...config.claudePendingAuth, expiresAt: new Date(0).toISOString() } } })
          .where(and(eq(integrationsTable.workspaceId, 'ws1'), eq(integrationsTable.type, 'selfhosted')));
      }
      const res = await pendingRoute();
      expect(res.status).toBe(404);
      expect(JSON.parse(res.text)).toMatchObject({ code: 'signin_not_found' });
    });

    const cancel = (body: Record<string, unknown>) => fetch(`${url}/cloud-providers/selfhosted/claude/cancel`, {
      method: 'POST', headers, body: JSON.stringify({ workspaceId: 'ws1', ...body }),
    });

    it('cancel clears the pending sign-in it names', async () => {
      const started = await authorize();
      const signInId = (started.body.data as { signInId?: string }).signInId;
      expect(signInId).toMatch(/^[0-9a-f]{32}$/);
      expect(JSON.parse((await pendingRoute()).text).data.signInId).toBe(signInId);
      const res = await cancel({ signInId });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { data: { cleared: boolean } }).data.cleared).toBe(true);
      expect((await integrationRow())!.config).not.toHaveProperty('claudePendingAuth');
      expect((await pendingRoute()).status).toBe(404);
    });

    it.each([
      ['another sign-in', { signInId: 'f'.repeat(32) }, 200],
      ['no identifier', {}, 400],
    ])('cancel leaves the live sign-in alone for %s', async (_name, body, status) => {
      await authorize();
      const before = await stored();
      const res = await cancel(body);
      expect(res.status).toBe(status);
      expect((await stored()).state).toBe(before.state);
    });

    it('does not bring back a sign-in that finished while the reuse read it', async () => {
      await authorize();
      const { state } = await stored();
      // /complete clears the row between the reuse's read and its write.
      const row = await integrationRow();
      const { claudePendingAuth: _gone, ...rest } = row!.config as Record<string, unknown>;
      await db.update(integrationsTable).set({ config: rest })
        .where(and(eq(integrationsTable.workspaceId, 'ws1'), eq(integrationsTable.type, 'selfhosted')));
      expect(await extendPendingClaudeAuth('ws1', state, new Date(Date.now() + 60_000).toISOString())).toBe(false);
      expect((await integrationRow())!.config).not.toHaveProperty('claudePendingAuth');
    });

    it('mints a new sign-in rather than reuse one an older backend stored without an id', async () => {
      await authorize();
      const row = await integrationRow();
      const config = row!.config as { claudePendingAuth: Record<string, unknown> };
      const { signInId: _id, ...legacy } = config.claudePendingAuth;
      await db.update(integrationsTable).set({ config: { ...config, claudePendingAuth: legacy } })
        .where(and(eq(integrationsTable.workspaceId, 'ws1'), eq(integrationsTable.type, 'selfhosted')));
      const again = await authorize();
      expect(again.body.data.reused).toBe(false);
      expect((again.body.data as { signInId?: string }).signInId).toBeTruthy();
    });

    it('accepts the callback page address pasted whole', async () => {
      await authorize();
      const { state } = await stored();
      connected();
      const res = await complete(` https://console.anthropic.com/oauth/code/callback?code=the-code&state=${state}\n`);
      expect(res.body.success).toBe(true);
      expect(exchange).toHaveBeenCalledWith(expect.objectContaining({ code: 'the-code', state }));
    });

    it('refuses an address from a different sign-in', async () => {
      await authorize();
      const res = await complete('https://console.anthropic.com/oauth/code/callback?code=the-code&state=other');
      expect(res.body.code).toBe('signin_state_mismatch');
      expect(exchange).not.toHaveBeenCalled();
    });

    it('answers invalid_code for an address with no code in it', async () => {
      await authorize();
      const res = await complete('https://claude.ai/settings');
      expect(res.body.code).toBe('invalid_code');
      expect(exchange).not.toHaveBeenCalled();
    });

    it('captures agent_connected on the server for a finished sign-in', async () => {
      await authorize();
      connected();
      await complete('the-code');
      expect(agentConnected).toHaveBeenCalledWith('ws1', { agent: 'claude', kind: 'claude_oauth', method: 'oauth', reconnect: false });
    });

    it('captures agent_connected on the server for a pasted API key', async () => {
      const res = await fetch(`${url}/cloud-providers/selfhosted/accounts`, {
        method: 'POST', headers,
        body: JSON.stringify({ workspaceId: 'ws1', agent: 'claude', kind: 'anthropic_key', key: 'sk-ant-api-test' }),
      });
      expect(res.status).toBe(201);
      expect(agentConnected).toHaveBeenCalledWith('ws1', { agent: 'claude', kind: 'anthropic_key', method: 'api_key' });
    });

    it('does not capture agent_connected for a failed exchange', async () => {
      await authorize();
      await complete('bad');
      expect(agentConnected).not.toHaveBeenCalled();
    });
  });
});
