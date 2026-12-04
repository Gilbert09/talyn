import type { CloudProviderInfo } from '@talyn/client/native';
import { useEffect } from 'react';

import { useMobileRuntime } from '../../auth/AuthProvider';
import { trackEvent } from '../../lib/analytics';
import { ConnectAgentSheet } from './connect/ConnectAgentSheet';

/** The actions on mobile that need an agent. Web's `AgentRequiredAction` adds loops and skills, which mobile does not run. */
export type AgentRequiredAction = 'start_session' | 'fix_pr' | 'code_review';

/** What works with no agent connected. Web says the same under "Skip for now". */
export const WORKS_WITHOUT_AGENT = 'You can still track and merge pull requests.';

const ACTION_TAIL: Record<AgentRequiredAction, string> = {
  start_session: 'run this session',
  fix_pr: 'fix this pull request',
  code_review: 'review this pull request',
};

/** The one sentence that says why an action needs an agent. Mirrors web `agentRequiredMessage`. */
export function agentRequiredMessage(action: AgentRequiredAction, posthogOnly = false): string {
  return `Connect ${posthogOnly ? 'PostHog Code' : 'Claude or ChatGPT'} so Talyn can ${ACTION_TAIL[action]}.`;
}

type ProviderAgents = Pick<CloudProviderInfo, 'type' | 'connected'> & { connectedAgents?: readonly string[] };

/**
 * Mirrors web `sessionAgentConnected`: where the fleet is offered only a fleet
 * agent counts, otherwise PostHog Code. Null while the providers load, so a
 * slow load never blocks somebody who has an agent.
 */
export function agentConnected(providers: readonly ProviderAgents[] | undefined): boolean | null {
  if (!providers) return null;
  const fleet = providers.find((provider) => provider.type === 'selfhosted');
  if (!fleet) return providers.some((provider) => provider.type === 'posthog_code' && provider.connected);
  const agents = fleet.connectedAgents ?? [];
  return agents.includes('claude') || agents.includes('codex') || agents.includes('antigravity');
}

/**
 * The connect sheet, opened by an action that needs an agent. Its title is the
 * reason, and each open records `agent_required_prompt_viewed`, like web.
 */
export function AgentRequiredSheet({ action, onClose }: { action: AgentRequiredAction | null; onClose(): void }) {
  const { workflow } = useMobileRuntime();
  useEffect(() => {
    if (action) trackEvent('agent_required_prompt_viewed', { action });
  }, [action]);
  return <ConnectAgentSheet visible={action !== null} onClose={onClose} title={action ? agentRequiredMessage(action) : undefined}
    onConnected={() => { workflow.refresh('readiness'); workflow.refresh('providers'); }} />;
}
