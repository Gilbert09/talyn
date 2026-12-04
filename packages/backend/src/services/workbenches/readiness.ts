import { workspaceHasFeature } from '../featureFlags.js';
import type {
  WorkbenchAgent,
  WorkbenchAgentReadiness,
  WorkbenchReadiness,
  WorkbenchReadinessReason,
} from '@talyn/shared';
import { fleetRefusalReason, workspaceMayUseFleet } from '../cloudProviders/fleetAccess.js';
import { getCloudProvider } from '../cloudProviders/registry.js';
import { subscriptionUsageFallback } from '../selfHosted/accountSelection.js';
import { listFleetAccounts } from '../selfHosted/accounts.js';
import { fleetAgentStatus } from '../selfHosted/credentials.js';
import { workspaceAgentModel } from '../selfHosted/fleetModel.js';
import { userMayUseWorkbenches, workbenchesRefusalReason } from './access.js';
import { fleetDeploymentGap, fleetNotDeployedMessage, WorkbenchError } from './errors.js';

/**
 * What this backend can run for a workspace, asked BEFORE a create so the UI
 * can disable a choice and say why. The create and retry routes refuse on the
 * same answer, so the two cannot disagree.
 *
 * No network call to the fleet: every check reads config, a flag or the
 * workspace's credential row. A sandbox that would fail later for a reason
 * only the fleet knows (no capacity) still fails on the workbench, visibly.
 */

const AGENT_LABEL: Record<WorkbenchAgent, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };

export interface ReadinessUser {
  id: string;
  email?: string | null;
}

export async function workbenchReadiness(
  workspaceId: string,
  user: ReadinessUser,
  { includeUsage = false } = {},
): Promise<WorkbenchReadiness> {
  const reasons: WorkbenchReadinessReason[] = [];

  if (!(await userMayUseWorkbenches({ distinctId: user.id, email: user.email }))) {
    reasons.push({ code: 'flag_off', message: `Sessions are not available: ${workbenchesRefusalReason()}.` });
  }
  if (!getCloudProvider('selfhosted')) {
    reasons.push({
      code: 'fleet_disabled',
      message: 'Talyn Fleet is not enabled on this backend: set FLEET_ENABLED=true.',
    });
  }
  if (fleetDeploymentGap()) {
    reasons.push({ code: 'fleet_not_deployed', message: fleetNotDeployedMessage() });
  }
  if (!(await workspaceMayUseFleet(workspaceId))) {
    reasons.push({ code: 'fleet_not_allowed', message: `Talyn Fleet is not available: ${fleetRefusalReason()}.` });
  }

  const accounts = includeUsage && reasons.length === 0 ? await listFleetAccounts(workspaceId) : undefined;
  const status = await fleetAgentStatus(workspaceId, accounts);
  const connected = status.connectedAgents ?? [];
  const reauth = status.reauthAgents ?? [];
  const agentReadiness = (agent: WorkbenchAgent): WorkbenchAgentReadiness => {
    const label = AGENT_LABEL[agent];
    if (!connected.includes(agent)) {
      return {
        ok: false,
        reason: {
          code: 'agent_not_connected',
          message: `No ${label} subscription is connected to this workspace. Connect it in Settings → Talyn Fleet.`,
        },
      };
    }
    if (reauth.includes(agent)) {
      return {
        ok: false,
        reason: {
          code: 'agent_reauth_required',
          message: `The ${label} sign-in for this workspace has expired. Reconnect it in Settings → Talyn Fleet.`,
        },
      };
    }
    return { ok: true };
  };
  const agents: Record<WorkbenchAgent, WorkbenchAgentReadiness> = {
    claude: agentReadiness('claude'),
    codex: agentReadiness('codex'),
    antigravity: (await workspaceHasFeature('antigravity', workspaceId)).enabled ? agentReadiness('antigravity')
      : { ok: false, reason: { code: 'flag_off', message: 'Antigravity is not enabled for this workspace.' } },
  };
  if (reasons.length === 0) {
    const noAgentReason = noAgentConnectedReason(agents);
    if (noAgentReason) reasons.push(noAgentReason);
  }
  const usageFallback = accounts && await subscriptionUsageFallback(accounts, (agent) => workspaceAgentModel(workspaceId, agent));

  return {
    sandbox: {
      ok: reasons.length === 0 && Object.values(agents).some((a) => a.ok),
      reasons,
      agents,
      ...(usageFallback && { usageFallback }),
    },
  };
}

/**
 * The one top-level reason when no agent can run and nothing else blocks:
 * what a person must do next. Agents switched off by a flag are not a choice.
 */
function noAgentConnectedReason(
  agents: Record<WorkbenchAgent, WorkbenchAgentReadiness>,
): WorkbenchReadinessReason | null {
  const entries = (Object.keys(agents) as WorkbenchAgent[])
    .map((agent) => ({ agent, entry: agents[agent] }))
    .filter(({ entry }) => entry.reason?.code !== 'flag_off');
  if (entries.length === 0 || entries.some(({ entry }) => entry.ok)) return null;
  const reauth = entries.filter(({ entry }) => entry.reason?.code === 'agent_reauth_required');
  if (reauth.length > 0) {
    const names = reauth.map(({ agent }) => AGENT_LABEL[agent]).join(' and ');
    return {
      code: 'agent_reauth_required',
      message: `Reconnect ${names} to start a session. The sign-in has expired.`,
    };
  }
  if (entries.every(({ entry }) => entry.reason?.code === 'agent_not_connected')) {
    return { code: 'agent_not_connected', message: 'Connect Claude or Codex to start a session.' };
  }
  return null;
}

/** The HTTP status for a reason, when a route refuses on it. */
const REASON_STATUS: Record<string, number> = {
  flag_off: 403,
  fleet_disabled: 503,
  fleet_not_deployed: 503,
  fleet_not_allowed: 403,
  agent_not_connected: 409,
  agent_reauth_required: 409,
};

/**
 * Why a sandbox workbench on `agent` cannot start now, as the error a route
 * answers with; null when it can. The first global reason wins, then the
 * agent's own.
 */
export function sandboxRefusal(readiness: WorkbenchReadiness, agent: WorkbenchAgent): WorkbenchError | null {
  const reason = readiness.sandbox.reasons[0] ?? readiness.sandbox.agents[agent]?.reason;
  if (!reason) return null;
  return new WorkbenchError(reason.message, REASON_STATUS[reason.code] ?? 409, reason.code);
}

/** A session can start with either vendor. A turn still needs its own agent's key. */
export function sessionSandboxRefusal(readiness: WorkbenchReadiness, agent: WorkbenchAgent): WorkbenchError | null {
  const refusal = sandboxRefusal(readiness, agent);
  if (!refusal) return null;
  // Claude and Codex share a box: either vendor's key starts a session.
  // Antigravity has its own credential and no alternative.
  if (agent === 'antigravity') return refusal;
  return sandboxRefusal(readiness, agent === 'claude' ? 'codex' : 'claude') ? refusal : null;
}
