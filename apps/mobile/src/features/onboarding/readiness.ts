import type { WorkbenchAgent, WorkbenchReadiness } from '@talyn/shared';

/** The fix a sign-in gives: connect the agent, or sign in to it again. */
export type ReadinessFix = 'connect' | 'reauth';

export interface ReadinessRow {
  key: 'sandbox' | WorkbenchAgent;
  label: string;
  state: 'loading' | 'ready' | 'blocked';
  detail: string;
  fix: ReadinessFix | null;
}

const AGENT_NAMES: Record<WorkbenchAgent, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
const AGENTS: WorkbenchAgent[] = ['claude', 'codex', 'antigravity'];
const FIXES: Record<string, ReadinessFix> = { agent_not_connected: 'connect', agent_reauth_required: 'reauth' };

interface Choice { available: boolean; reason?: string; fix: ReadinessFix | null }

type Sandbox = WorkbenchReadiness['sandbox'];

/** The sign-in that fixes a sandbox where Claude and Codex are both blocked by one, else null. */
function noAgentFix(sandbox: Sandbox): ReadinessFix | null {
  const fixes = (['claude', 'codex'] as const).map((agent) => {
    const entry = sandbox.agents?.[agent];
    return entry && !entry.ok && entry.reason ? FIXES[entry.reason.code] : undefined;
  });
  if (!fixes.every(Boolean)) return null;
  return fixes.includes('reauth') ? 'reauth' : 'connect';
}

/** The sandbox row's sentence when nothing can run and a sign-in is the way out. */
function connectDetail(sandbox: Sandbox): string | null {
  const global = sandbox.reasons[0];
  if (global) return FIXES[global.code] ? global.message : null;
  const fix = noAgentFix(sandbox);
  if (!fix) return null;
  return fix === 'reauth' ? 'Reconnect Claude or Codex to start a session.' : 'Connect Claude or Codex to start a session.';
}

/** Mirrors web `agentChoice`: a sandbox problem first, then the agent's own. */
export function agentChoice(readiness: WorkbenchReadiness, agent: WorkbenchAgent): Choice {
  const { sandbox } = readiness;
  // A connect reason is the same fix each agent row carries, so those rows keep their own text.
  const global = sandbox.reasons[0];
  if (!sandbox.ok && global && !FIXES[global.code]) return { available: false, reason: global.message, fix: null };
  if (!sandbox.ok && !global && !noAgentFix(sandbox)) return { available: false, reason: 'Cloud sessions are unavailable', fix: null };
  const entry = sandbox.agents?.[agent];
  if (agent === 'antigravity' && !entry) return { available: false, reason: 'Antigravity is not available.', fix: null };
  if (entry && !entry.ok) {
    return { available: false, reason: entry.reason?.message ?? `${AGENT_NAMES[agent]} is not connected`,
      fix: entry.reason ? FIXES[entry.reason.code] ?? null : null };
  }
  return { available: true, fix: null };
}

/**
 * Web's Welcome checklist: whether a session can start at all, then each
 * agent, each with the fix a person can make from the phone.
 */
export function readinessRows(readiness: WorkbenchReadiness | undefined): ReadinessRow[] {
  if (!readiness) {
    const keys: ReadinessRow['key'][] = ['sandbox', ...AGENTS];
    return keys.map((key) => ({ key, label: key === 'sandbox' ? 'Sandbox' : AGENT_NAMES[key], state: 'loading', detail: 'Checking', fix: null }));
  }
  const agents = AGENTS.map((agent) => ({ agent, choice: agentChoice(readiness, agent) }));
  const first = agents.find((item) => item.choice.available);
  const sandbox: ReadinessRow = first
    ? { key: 'sandbox', label: 'Sandbox', state: 'ready', detail: 'Ready', fix: null }
    // Each agent row carries its own fix, so the sandbox row carries none.
    : { key: 'sandbox', label: 'Sandbox', state: 'blocked', detail: connectDetail(readiness.sandbox) ?? agents[0].choice.reason ?? 'Cloud sessions are unavailable', fix: null };
  return [sandbox, ...agents.map(({ agent, choice }): ReadinessRow => ({
    key: agent, label: AGENT_NAMES[agent], state: choice.available ? 'ready' : 'blocked',
    detail: choice.available ? 'Ready' : choice.reason ?? 'Not available', fix: choice.fix,
  }))];
}

/**
 * Nothing set up yet: no agent can run and the only blockers are connections a
 * person makes. A sandbox outage is not this: the composer shows that itself.
 */
export function nothingConnected(readiness: WorkbenchReadiness | undefined): boolean {
  if (!readiness || readiness.sandbox.reasons.some((reason) => !FIXES[reason.code])) return false;
  // An agent switched off by a flag, or one an older backend does not report, is not something to connect.
  const entries = AGENTS.map((agent) => readiness.sandbox.agents?.[agent])
    .filter((entry): entry is NonNullable<typeof entry> => !!entry && entry.reason?.code !== 'flag_off');
  return entries.length > 0 && entries.every((entry) => !entry.ok && entry.reason?.code === 'agent_not_connected');
}
