import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  WorkbenchAgent,
  WorkbenchLocalReadiness,
  WorkbenchReadiness,
} from '@talyn/shared';
import { api, ApiNetworkError } from './api';
import { getWorkbenchBridge } from './workbenchBridge';

export type SandboxReadiness = WorkbenchReadiness['sandbox'];
export type WorkbenchRuntime = 'sandbox' | 'local';

export interface ReadinessState {
  sandbox: SandboxReadiness | null;
  local: WorkbenchLocalReadiness | null;
}

export interface Choice {
  available: boolean;
  reason?: string;
  /** Does not block the choice (for example, no terminal). */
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

function localAgentChoice(
  local: WorkbenchLocalReadiness | null,
  agent: WorkbenchAgent,
): Choice {
  if (!local)
    return { available: false, reason: 'Local tools are only available in the desktop app' };
  if (!local.git.ok) return { available: false, reason: 'Git is not installed on this machine' };
  if (agent === 'antigravity') return { available: false, reason: 'Antigravity requires a cloud session.' };
  if (!local[agent].ok)
    return {
      available: false,
      reason: `${AGENT_NAMES[agent]} is not installed on this machine`,
    };
  return local.pty.ok
    ? { available: true }
    : {
        available: true,
        warning: `The terminal is unavailable${local.pty.error ? `: ${local.pty.error}` : ''}`,
      };
}

export function agentChoice(
  readiness: ReadinessState,
  runtime: WorkbenchRuntime,
  agent: WorkbenchAgent,
): Choice {
  if (runtime === 'local') return localAgentChoice(readiness.local, agent);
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

export function runtimeChoice(
  readiness: ReadinessState,
): Record<WorkbenchRuntime, Choice> {
  const agents: WorkbenchAgent[] = ['claude', 'codex'];
  const pick = (runtime: WorkbenchRuntime): Choice => {
    const choices = agents.map((agent) => agentChoice(readiness, runtime, agent));
    const usable = choices.find((choice) => choice.available);
    if (usable) return usable;
    return { available: false, reason: choices[0]?.reason, ...(choices[0]?.connect ? { connect: choices[0].connect } : {}) };
  };
  return { sandbox: pick('sandbox'), local: pick('local') };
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
  const [state, setState] = useState<ReadinessState & { workspaceId?: string | null }>({ sandbox: null, local: null });
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const call = ++latest.current;
    setLoading(true);
    const bridge = getWorkbenchBridge();
    const [sandbox, local] = await Promise.all([
      workspaceId
        ? api.workbenches
            .readiness(workspaceId)
            .then((value) => value.sandbox)
            .catch(unreachable)
        : Promise.resolve(null),
      bridge?.readiness
        ? bridge.readiness().catch(() => null)
        : Promise.resolve(null),
    ]);
    if (call !== latest.current) return;
    setState({ sandbox, local, workspaceId });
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

  return { sandbox, local: state.local, loading, refresh };
}
