import { useCallback } from 'react';
import { useWorkspaceStore, type AgentRequiredAction } from '../stores/workspace';
import { sessionAgentConnected } from './agentConnection';

const ACTION_TAIL: Record<AgentRequiredAction, string> = {
  start_session: 'run this session',
  fix_pr: 'fix this pull request',
  run_skill: 'run this skill on the pull request',
  code_review: 'review this pull request',
  loop: 'run this scheduled rule',
};

/**
 * The one sentence that says why an action needs an agent. `posthogOnly` is a
 * workspace with no fleet whose only agent is PostHog Code.
 */
export function agentRequiredMessage(action: AgentRequiredAction, posthogOnly = false): string {
  return `Connect ${posthogOnly ? 'PostHog Code' : 'Claude or ChatGPT'} so Talyn can ${ACTION_TAIL[action]}.`;
}

/**
 * Gate for an action that needs an agent. `requireAgent` returns true when the
 * action can go ahead; otherwise it opens the connect modal with the reason and
 * returns false. While the provider list is still loading it lets the action
 * through, so a slow load never blocks somebody who has an agent.
 */
export function useAgentRequired() {
  const connected = useWorkspaceStore((s) =>
    s.cloudProviders == null ? null : sessionAgentConnected(s.cloudProviders, s.posthogStatus?.connected === true)
  );
  const openConnectAgent = useWorkspaceStore((s) => s.openConnectAgent);
  const requireAgent = useCallback(
    (action: AgentRequiredAction): boolean => {
      if (connected !== false) return true;
      openConnectAgent(null, 'agent_required', action);
      return false;
    },
    [connected, openConnectAgent]
  );
  return { connected, requireAgent };
}
