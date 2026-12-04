jest.mock('../renderer/lib/api', () => ({ ApiNetworkError: class extends Error {}, api: { workbenches: {} } }));

import type { WorkbenchLocalReadiness } from '@talyn/shared';
import { agentChoice, runtimeChoice } from '../renderer/lib/readiness';

const okSandbox = {
  ok: true,
  reasons: [],
  agents: { claude: { ok: true }, codex: { ok: true } },
};
const okLocal: WorkbenchLocalReadiness = {
  claude: { ok: true, path: '/bin/claude' },
  codex: { ok: false },
  pty: { ok: true },
  git: { ok: true, path: '/usr/bin/git' },
};

describe('agentChoice', () => {
  it('allows local when the agent and git exist', () => {
    expect(agentChoice({ sandbox: null, local: okLocal }, 'local', 'claude')).toEqual({ available: true });
  });
  it('refuses a missing agent CLI', () => {
    const choice = agentChoice({ sandbox: null, local: okLocal }, 'local', 'codex');
    expect(choice.available).toBe(false);
    expect(choice.reason).toMatch(/Codex/);
  });
  it('refuses without git', () => {
    const local = { ...okLocal, git: { ok: false } };
    expect(agentChoice({ sandbox: null, local }, 'local', 'claude').available).toBe(false);
  });
  it('treats a pty failure as a warning only', () => {
    const local = { ...okLocal, pty: { ok: false, error: 'NODE_MODULE_VERSION' } };
    const choice = agentChoice({ sandbox: null, local }, 'local', 'claude');
    expect(choice.available).toBe(true);
    expect(choice.warning).toMatch(/NODE_MODULE_VERSION/);
  });
  it('refuses local without the bridge', () => {
    expect(agentChoice({ sandbox: null, local: null }, 'local', 'claude').available).toBe(false);
  });
  it('uses the sandbox reasons', () => {
    const sandbox = { ok: false, reasons: [{ code: 'flag_off', message: 'Off' }], agents: okSandbox.agents };
    expect(agentChoice({ sandbox, local: null }, 'sandbox', 'claude')).toEqual({ available: false, reason: 'Off' });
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
    expect(agentChoice({ sandbox, local: null }, 'sandbox', 'claude')).toEqual({ available: false, reason, connect });
    expect(runtimeChoice({ sandbox, local: null }).sandbox).toEqual({ available: false, reason, connect });
  });
  it('keeps a non-connect reason and its own message when agents are blocked too', () => {
    const sandbox = {
      ok: false,
      reasons: [{ code: 'fleet_disabled', message: 'Fleet is off.' }],
      agents: { claude: NOT_CONNECTED, codex: NOT_CONNECTED },
    };
    expect(runtimeChoice({ sandbox, local: null }).sandbox).toEqual({ available: false, reason: 'Fleet is off.' });
  });
  it('does not offer connect when the agents give no connect codes', () => {
    const sandbox = { ok: false, reasons: [], agents: { claude: { ok: false }, codex: NOT_CONNECTED } };
    expect(agentChoice({ sandbox, local: null }, 'sandbox', 'claude')).toEqual({ available: false, reason: 'Cloud sessions are unavailable' });
  });
  it('uses the per-agent sandbox reason', () => {
    const sandbox = {
      ...okSandbox,
      agents: { ...okSandbox.agents, codex: { ok: false, reason: { code: 'agent_not_connected', message: 'Connect Codex' } } },
    };
    expect(agentChoice({ sandbox, local: null }, 'sandbox', 'codex').reason).toBe('Connect Codex');
    expect(agentChoice({ sandbox, local: null }, 'sandbox', 'claude').available).toBe(true);
  });
  it('is unavailable while the sandbox answer is pending', () => {
    expect(agentChoice({ sandbox: null, local: null }, 'sandbox', 'claude').available).toBe(false);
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
    expect(agentChoice({ sandbox, local: null }, 'sandbox', 'claude').connect).toBe(connect);
    expect(agentChoice({ sandbox, local: null }, 'sandbox', 'codex').connect).toBeUndefined();
  });
  it('never marks a local agent as fixed in Settings', () => {
    const local = { ...okLocal, claude: { ok: false } };
    expect(agentChoice({ sandbox: null, local }, 'local', 'claude').connect).toBeUndefined();
  });
});

describe('runtimeChoice', () => {
  it('is available when any agent works', () => {
    const result = runtimeChoice({ sandbox: okSandbox, local: okLocal });
    expect(result.sandbox.available).toBe(true);
    expect(result.local.available).toBe(true);
  });
  it('reports why neither works', () => {
    const result = runtimeChoice({
      sandbox: { ok: false, reasons: [{ code: 'unreachable', message: 'Down' }], agents: okSandbox.agents },
      local: { ...okLocal, claude: { ok: false } },
    });
    expect(result.sandbox).toEqual({ available: false, reason: 'Down' });
    expect(result.local.available).toBe(false);
    expect(result.local.reason).toBeTruthy();
  });
});
