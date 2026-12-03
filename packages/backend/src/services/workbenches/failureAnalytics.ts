import { resolveFleetModel } from '@talyn/shared';
import { captureWorkspaceEvent } from '../analytics.js';

/**
 * Why a session or one of its chats went to `error`. One class per path that
 * writes the status, so a breakdown separates Talyn's own failures (the box,
 * the launch) from the agent's.
 */
export type WorkbenchFailureReason =
  | 'provision_failed'
  | 'sandbox_lost'
  | 'launch_failed'
  | 'lost_contact'
  | 'agent_stopped'
  | 'agent_error'
  | 'run_failed'
  | 'no_sandbox'
  | 'credentials'
  | 'usage_limit'
  | 'provider_outage'
  | 'disk_full';

export interface WorkbenchFailure {
  workspaceId: string;
  workbenchId: string;
  /** Absent when the whole session failed. */
  chatId?: string;
  reason: WorkbenchFailureReason;
  agent: string;
  /** The model as the row or the message names it, before a retired id is replaced. */
  requestedModel: string | null | undefined;
  runtime: string;
  kind: string;
  turn?: number;
  /** The status message the clients show. */
  message: string | null;
}

/** Pure, for the tests: the properties of one `session_failed` event. */
export function workbenchFailedProperties(failure: WorkbenchFailure): Record<string, unknown> {
  const requested = failure.requestedModel || null;
  const model = resolveFleetModel(requested ?? undefined) ?? null;
  return {
    scope: failure.chatId ? 'chat' : 'session',
    reason: failure.reason,
    workbench_id: failure.workbenchId,
    ...(failure.chatId ? { chat_id: failure.chatId } : {}),
    agent: failure.agent,
    model,
    // Only when it differs: a retired id that a client still sends.
    ...(requested && requested !== model ? { model_requested: requested } : {}),
    runtime: failure.runtime,
    kind: failure.kind,
    ...(failure.turn !== undefined ? { turn: failure.turn } : {}),
    ...(failure.message ? { error_reason: failure.message.slice(0, 300) } : {}),
  };
}

/** `session_failed`: a session or one of its chats went to `error`. Fire-and-forget. */
export function captureWorkbenchFailed(failure: WorkbenchFailure): void {
  captureWorkspaceEvent(failure.workspaceId, 'session_failed', workbenchFailedProperties(failure));
}
