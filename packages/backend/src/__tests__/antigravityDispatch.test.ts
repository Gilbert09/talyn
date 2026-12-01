import { describe, expect, it, vi } from 'vitest';
import { ANTIGRAVITY_SESSIONS_ONLY } from '@talyn/shared';
const { gate } = vi.hoisted(() => ({ gate: vi.fn() }));
vi.mock('../services/selfHosted/antigravityAccess.js', () => ({ requireAntigravity: gate }));
vi.mock('../services/mcpServers/dispatch.js', () => ({ mcpServersFor: async () => [] }));
vi.mock('../services/selfHosted/privateRoutes.js', () => ({ sandboxPolicyForWorkspace: async (_id: string, policy: object) => policy }));
import { buildSandboxCreateBody } from '../services/selfHosted/sandboxRun.js';

const googleState = { files: [{ path: '.gemini/antigravity-cli/antigravity-oauth-token' as const, contentB64: 'b3BhcXVl' }, { path: '.config/antigravity/credential-user-scope' as const, contentB64: 'c2NvcGU=' }] };
const creds = { claudeToken: 'claude', openaiKey: 'codex', googleState, googleKey: 'gemini' };
const base = { id: 'box', workspaceId: 'workspace', githubToken: 'github', mcpServerIds: [], model: 'gemini-4-hydrogen-low', creds };

describe('vendor credential isolation', () => {
  it.each([
    ['anthropic', { anthropicKey: 'claude' }, { openai: 'none', google: 'none' }],
    ['openai', { openaiKey: 'codex' }, { anthropic: 'none', google: 'none' }],
    ['google', { googleState, googleKey: 'gemini' }, { anthropic: 'none', openai: 'none' }],
  ] as const)('selects and suppresses credentials for %s', async (provider, expected, suppression) => {
    const result = await buildSandboxCreateBody({ ...base, provider });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toMatchObject({ ...expected, provider, policy: { credentials: suppression } });
    for (const field of ['anthropicKey', 'openaiKey', 'googleState', 'googleKey']) {
      if (!(field in expected)) expect(result.body).not.toHaveProperty(field);
    }
  });
  it.each(['anthropic', 'openai', 'google'] as const)('refuses missing %s credentials', async (provider) => {
    expect((await buildSandboxCreateBody({ ...base, provider, creds: {} })).ok).toBe(false);
  });
  it('refuses Google tasks before calling the fleet', async () => {
    expect(await buildSandboxCreateBody({ ...base, provider: 'google', task: { taskType: 'code_writing', prompt: 'work' } }))
      .toEqual({ ok: false, error: ANTIGRAVITY_SESSIONS_ONLY });
  });
  it('rechecks the flag before creating a Google box', async () => {
    gate.mockRejectedValueOnce(new Error('disabled'));
    await expect(buildSandboxCreateBody({ ...base, provider: 'google' })).rejects.toThrow('disabled');
  });
});
