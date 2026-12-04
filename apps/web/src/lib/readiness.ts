import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkbenchAgent, WorkbenchReadiness } from '@talyn/shared';
import { api, ApiNetworkError } from './api';

/**
 * Whether a new session can start, and with which agent. The browser has only
 * the sandbox runtime, so there is no runtime choice and no local half: the
 * desktop app's `local` readiness comes from its Electron bridge.
 */

export type SandboxReadiness = WorkbenchReadiness['sandbox'];

export interface ReadinessState {
  sandbox: SandboxReadiness | null;
}

export interface Choice {
  available: boolean;
  reason?: string;
  /** Does not block the choice. */
  warning?: string;
  /**
   * The fix is in Settings: connect this agent's subscription, or sign in to it
   * again. Absent when the agent is blocked for another reason.
   */
  connect?: 'connect' | 'reauth';
}

/** Readiness codes that a sign-in in Settings fixes. */
const CONNECT_CODES: Record<string, Choice['connect']> = {
  agent_not_connected: 'connect',
  agent_reauth_required: 'reauth',
};

/**
 * A backend that predates the top-level reason answers an empty list when no
 * agent is connected. The same answer is read from the agents here.
 */
function connectChoiceFromAgents(sandbox: SandboxReadiness): Choice | null {
  const entries = (['claude', 'codex'] as const).map((agent) => sandbox.agents?.[agent]);
  if (!entries.every((entry) => entry && !entry.ok && entry.reason && CONNECT_CODES[entry.reason.code])) return null;
  const reauth = entries.some((entry) => entry?.reason?.code === 'agent_reauth_required');
  return reauth
    ? { available: false, reason: 'Reconnect Claude or Codex to start a session.', connect: 'reauth' }
    : { available: false, reason: 'Connect Claude or Codex to start a session.', connect: 'connect' };
}

/** The choice when no agent can run: the sandbox's own reason, else what the agents say. */
function sandboxBlocked(sandbox: SandboxReadiness): Choice {
  const reason = sandbox.reasons[0];
  if (reason) {
    const connect = CONNECT_CODES[reason.code];
    return { available: false, reason: reason.message, ...(connect ? { connect } : {}) };
  }
  return connectChoiceFromAgents(sandbox) ?? { available: false, reason: 'Cloud sessions are unavailable' };
}

const AGENT_NAMES: Record<WorkbenchAgent, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
};

export function agentChoice(readiness: ReadinessState, agent: WorkbenchAgent): Choice {
  const { sandbox } = readiness;
  if (!sandbox) return { available: false, reason: 'Checking cloud availability' };
  if (!sandbox.ok) return sandboxBlocked(sandbox);
  const entry = sandbox.agents?.[agent];
  if (agent === 'antigravity' && !entry) return { available: false, reason: 'Antigravity is not available.' };
  if (entry && !entry.ok)
    return {
      available: false,
      reason: entry.reason?.message ?? `${AGENT_NAMES[agent]} is not connected`,
      ...(entry.reason && CONNECT_CODES[entry.reason.code] ? { connect: CONNECT_CODES[entry.reason.code] } : {}),
    };
  return { available: true };
}

/** Whether a session can start at all: the first agent that can run, or why none can. */
export function sandboxChoice(readiness: ReadinessState): Choice {
  const agents: WorkbenchAgent[] = ['claude', 'codex'];
  const choices = agents.map((agent) => agentChoice(readiness, agent));
  return (
    choices.find((choice) => choice.available) ?? {
      available: false,
      reason: choices[0]?.reason,
      ...(choices[0]?.connect ? { connect: choices[0].connect } : {}),
    }
  );
}

const UNREACHABLE_RETRY_MS = 10_000;

export function isUnreachable(sandbox: SandboxReadiness | null): boolean {
  return sandbox?.reasons[0]?.code === 'unreachable';
}

function unreachable(error: unknown): SandboxReadiness {
  const offline = error instanceof ApiNetworkError && !error.online;
  return {
    ok: false,
    reasons: [
      {
        code: 'unreachable',
        message: offline ? 'You are offline' : 'Talyn’s server is not responding',
      },
    ],
    agents: {
      claude: { ok: false },
      codex: { ok: false },
    },
  };
}

export function useReadiness(workspaceId: string | null | undefined): ReadinessState & {
  loading: boolean;
  refresh: () => Promise<void>;
} {
  const [state, setState] = useState<ReadinessState & { workspaceId?: string | null }>({ sandbox: null });
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const call = ++latest.current;
    setLoading(true);
    const sandbox = workspaceId
      ? await api.workbenches
          .readiness(workspaceId)
          .then((value) => value.sandbox)
          .catch(unreachable)
      : null;
    if (call !== latest.current) return;
    setState({ sandbox, workspaceId });
    setLoading(false);
  }, [workspaceId]);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      latest.current++;
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh]);

  const sandbox = state.workspaceId === workspaceId ? state.sandbox : null;
  const down = isUnreachable(sandbox);
  useEffect(() => {
    if (!down) return undefined;
    const timer = window.setTimeout(() => void refresh(), UNREACHABLE_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [down, sandbox, refresh]);

  return { sandbox, loading, refresh };
}
