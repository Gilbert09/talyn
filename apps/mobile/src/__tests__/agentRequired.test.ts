import { agentConnected, agentRequiredMessage, WORKS_WITHOUT_AGENT } from '../features/agents/agentRequired';

jest.mock('../features/agents/connect/ConnectAgentSheet', () => ({ ConnectAgentSheet: () => null }));
jest.mock('../auth/AuthProvider', () => ({ useMobileRuntime: () => ({}) }));
jest.mock('../lib/analytics', () => ({ trackEvent: jest.fn() }));

describe('agentRequiredMessage', () => {
  it.each([
    ['start_session', false, 'Connect Claude or ChatGPT so Talyn can run this session.'],
    ['fix_pr', false, 'Connect Claude or ChatGPT so Talyn can fix this pull request.'],
    ['code_review', false, 'Connect Claude or ChatGPT so Talyn can review this pull request.'],
    ['fix_pr', true, 'Connect PostHog Code so Talyn can fix this pull request.'],
  ] as const)('%s (PostHog Code only: %s) matches web', (action, posthogOnly, expected) => {
    expect(agentRequiredMessage(action, posthogOnly)).toBe(expected);
  });

  it('says what works without an agent, with no em dash', () => {
    expect(WORKS_WITHOUT_AGENT).toBe('You can still track and merge pull requests.');
    for (const action of ['start_session', 'fix_pr', 'code_review'] as const) expect(agentRequiredMessage(action)).not.toContain('—');
  });
});

describe('agentConnected', () => {
  it.each([
    ['providers still loading', undefined, null],
    ['no providers at all', [], false],
    ['fleet with Claude', [{ type: 'selfhosted', connected: true, connectedAgents: ['claude'] }], true],
    ['fleet with Codex', [{ type: 'selfhosted', connected: true, connectedAgents: ['codex'] }], true],
    ['fleet with no agent, even with PostHog Code', [{ type: 'selfhosted', connected: false, connectedAgents: [] },
      { type: 'posthog_code', connected: true }], false],
    ['no fleet, PostHog Code connected', [{ type: 'posthog_code', connected: true }], true],
    ['no fleet, PostHog Code not connected', [{ type: 'posthog_code', connected: false }], false],
  ])('%s', (_name, providers, expected) => {
    expect(agentConnected(providers as never)).toBe(expected);
  });
});
