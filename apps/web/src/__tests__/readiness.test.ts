import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/api', () => ({ ApiNetworkError: class extends Error {}, api: { workbenches: {} } }));

import { agentChoice, isUnreachable, sandboxChoice } from '../lib/readiness';

const okSandbox = {
  ok: true,
  reasons: [],
  agents: { claude: { ok: true }, codex: { ok: true } },
};

describe('agentChoice', () => {
  it('allows an agent when the sandbox is ready', () => {
    expect(agentChoice({ sandbox: okSandbox }, 'claude')).toEqual({ available: true });
    expect(agentChoice({ sandbox: okSandbox }, 'codex')).toEqual({ available: true });
  });
  it('uses the sandbox reasons', () => {
    const sandbox = { ok: false, reasons: [{ code: 'flag_off', message: 'Off' }], agents: okSandbox.agents };
    expect(agentChoice({ sandbox }, 'claude')).toEqual({ available: false, reason: 'Off' });
  });
  it('falls back to a generic reason when the sandbox gives none', () => {
    const sandbox = { ok: false, reasons: [], agents: okSandbox.agents };
    expect(agentChoice({ sandbox }, 'claude')).toEqual({ available: false, reason: 'Cloud sessions are unavailable' });
  });
  const NOT_CONNECTED = { ok: false, reason: { code: 'agent_not_connected', message: 'No subscription.' } };
  const REAUTH = { ok: false, reason: { code: 'agent_reauth_required', message: 'Expired.' } };
  it.each([
    ['an old backend with nothing connected', [], { claude: NOT_CONNECTED, codex: NOT_CONNECTED }, 'Connect Claude or Codex to start a session.', 'connect'],
    ['an old backend with one sign-in expired', [], { claude: REAUTH, codex: NOT_CONNECTED }, 'Reconnect Claude or Codex to start a session.', 'reauth'],
    [
      'a new backend with nothing connected',
      [{ code: 'agent_not_connected', message: 'Connect Claude or Codex to start a session.' }],
      { claude: NOT_CONNECTED, codex: NOT_CONNECTED },
      'Connect Claude or Codex to start a session.',
      'connect',
    ],
    [
      'a new backend with a sign-in expired',
      [{ code: 'agent_reauth_required', message: 'Reconnect Claude to start a session. The sign-in has expired.' }],
      { claude: REAUTH, codex: NOT_CONNECTED },
      'Reconnect Claude to start a session. The sign-in has expired.',
      'reauth',
    ],
  ])('offers the connect action for %s', (_name, reasons, agents, reason, connect) => {
    const sandbox = { ok: false, reasons, agents };
    expect(agentChoice({ sandbox }, 'claude')).toEqual({ available: false, reason, connect });
    expect(sandboxChoice({ sandbox })).toEqual({ available: false, reason, connect });
  });
  it('keeps a non-connect reason and its own message when agents are blocked too', () => {
    const sandbox = {
      ok: false,
      reasons: [{ code: 'fleet_disabled', message: 'Fleet is off.' }],
      agents: { claude: NOT_CONNECTED, codex: NOT_CONNECTED },
    };
    expect(sandboxChoice({ sandbox })).toEqual({ available: false, reason: 'Fleet is off.' });
  });
  it('does not offer connect when the agents give no connect codes', () => {
    const sandbox = { ok: false, reasons: [], agents: { claude: { ok: false }, codex: NOT_CONNECTED } };
    expect(agentChoice({ sandbox }, 'claude')).toEqual({ available: false, reason: 'Cloud sessions are unavailable' });
  });
  it('uses the per-agent sandbox reason', () => {
    const sandbox = {
      ...okSandbox,
      agents: { ...okSandbox.agents, codex: { ok: false, reason: { code: 'agent_not_connected', message: 'Connect Codex' } } },
    };
    expect(agentChoice({ sandbox }, 'codex').reason).toBe('Connect Codex');
    expect(agentChoice({ sandbox }, 'claude').available).toBe(true);
  });
  it.each([
    ['agent_not_connected', 'connect'],
    ['agent_reauth_required', 'reauth'],
    ['flag_off', undefined],
    ['fleet_not_allowed', undefined],
  ])('marks %s as fixed in Settings: %s', (code, connect) => {
    const sandbox = {
      ...okSandbox,
      agents: { ...okSandbox.agents, claude: { ok: false, reason: { code, message: 'Blocked' } } },
    };
    expect(agentChoice({ sandbox }, 'claude').connect).toBe(connect);
    expect(agentChoice({ sandbox }, 'codex').connect).toBeUndefined();
  });
  it('does not mark an agent with no reason as fixed in Settings', () => {
    const sandbox = { ...okSandbox, agents: { ...okSandbox.agents, codex: { ok: false } } };
    expect(agentChoice({ sandbox }, 'codex').connect).toBeUndefined();
  });
  it('names the agent when its reason has no message', () => {
    const sandbox = { ...okSandbox, agents: { ...okSandbox.agents, codex: { ok: false } } };
    expect(agentChoice({ sandbox }, 'codex').reason).toBe('Codex is not connected');
  });
  it('is unavailable while the sandbox answer is pending', () => {
    expect(agentChoice({ sandbox: null }, 'claude')).toEqual({ available: false, reason: 'Checking cloud availability' });
  });
});

describe('sandboxChoice', () => {
  it('is available when any agent works', () => {
    const sandbox = { ...okSandbox, agents: { claude: { ok: false }, codex: { ok: true } } };
    expect(sandboxChoice({ sandbox }).available).toBe(true);
  });
  it('reports why no agent works', () => {
    const sandbox = { ok: false, reasons: [{ code: 'unreachable', message: 'Down' }], agents: okSandbox.agents };
    expect(sandboxChoice({ sandbox })).toEqual({ available: false, reason: 'Down' });
  });
});

describe('isUnreachable', () => {
  it.each([
    [null, false],
    [okSandbox, false],
    [{ ok: false, reasons: [{ code: 'unreachable', message: 'Down' }], agents: okSandbox.agents }, true],
    [{ ok: false, reasons: [{ code: 'flag_off', message: 'Off' }], agents: okSandbox.agents }, false],
  ])('%j → %s', (sandbox, expected) => {
    expect(isUnreachable(sandbox)).toBe(expected);
  });
});
