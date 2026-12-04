import { describe, it, expect, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { agentRequiredMessage, useAgentRequired } from '../lib/agentRequired';
import { useWorkspaceStore } from '../stores/workspace';

/**
 * The gate in front of every action that needs an agent. With none connected
 * the action opens the connect modal with its reason instead of failing.
 */

const FLEET_NONE = [{ type: 'selfhosted', connected: false, connectedAgents: [] }];
const FLEET_CLAUDE = [{ type: 'selfhosted', connected: true, connectedAgents: ['claude'] }];

beforeEach(() => {
  useWorkspaceStore.getState().closeConnectAgent();
  useWorkspaceStore.setState({ cloudProviders: null, posthogStatus: null });
});

describe('agentRequiredMessage', () => {
  it.each([
    ['start_session', false, 'Connect Claude or ChatGPT so Talyn can run this session.'],
    ['fix_pr', false, 'Connect Claude or ChatGPT so Talyn can fix this pull request.'],
    ['run_skill', false, 'Connect Claude or ChatGPT so Talyn can run this skill on the pull request.'],
    ['code_review', false, 'Connect Claude or ChatGPT so Talyn can review this pull request.'],
    ['loop', false, 'Connect Claude or ChatGPT so Talyn can run this scheduled rule.'],
    ['fix_pr', true, 'Connect PostHog Code so Talyn can fix this pull request.'],
  ] as const)('%s (PostHog Code only: %s)', (action, posthogOnly, expected) => {
    expect(agentRequiredMessage(action, posthogOnly)).toBe(expected);
  });

  it('uses no em dash', () => {
    for (const action of ['start_session', 'fix_pr', 'run_skill', 'code_review', 'loop'] as const) {
      expect(agentRequiredMessage(action)).not.toContain('—');
    }
  });
});

describe('useAgentRequired', () => {
  it.each([
    ['the provider list is still loading', null, null, true],
    ['an agent is connected', FLEET_CLAUDE, null, true],
    ['the fleet is not offered and PostHog Code is connected', [{ type: 'posthog_code', connected: true }], { connected: true }, true],
    ['no agent is connected', FLEET_NONE, null, false],
  ])('when %s, lets the action through: %s', (_name, providers, posthogStatus, allowed) => {
    useWorkspaceStore.setState({ cloudProviders: providers as never, posthogStatus: posthogStatus as never });
    const { result } = renderHook(() => useAgentRequired());
    let ok = false;
    act(() => {
      ok = result.current.requireAgent('code_review');
    });
    expect(ok).toBe(allowed);
    expect(useWorkspaceStore.getState().connectAgentOpen).toBe(!allowed);
  });

  it('opens the connect modal with the action and the agent_required source', () => {
    useWorkspaceStore.setState({ cloudProviders: FLEET_NONE as never });
    const { result } = renderHook(() => useAgentRequired());
    act(() => {
      result.current.requireAgent('loop');
    });
    expect(useWorkspaceStore.getState()).toMatchObject({
      connectAgentOpen: true,
      pendingCloudTask: null,
      connectAgentSource: 'agent_required',
      connectAgentAction: 'loop',
    });
  });
});
