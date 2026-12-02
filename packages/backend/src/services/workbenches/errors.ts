import type { SandboxSize } from '@talyn/shared';
import {
  FleetCapacityError,
  FleetDispatchUncertainError,
  FleetHttpError,
  FleetRunNotFoundError,
  FleetThrottleError,
  HIBERNATION_FETCH_FAILED,
  HOST_SILENT,
  HOST_UNRESPONSIVE,
} from '../selfHosted/client.js';
import {
  fleetApiToken,
  fleetGatewayToken,
  FleetNotDeployedError,
  fleetPinnedEndpoint,
} from '../selfHosted/credentials.js';
import { SANDBOX_LOST_MESSAGE } from './recovery.js';

export const SANDBOX_WAKING_MESSAGE = 'Waking this session is taking longer than usual. Talyn will try again shortly.';

/**
 * The fleet could not fetch the hibernated copy right now (503). The copy is
 * intact, so this is never a lost box: the next wake tries again.
 */
export function isHibernationFetchFailed(err: unknown): boolean {
  return (err instanceof FleetCapacityError || err instanceof FleetHttpError) && err.code === HIBERNATION_FETCH_FAILED;
}

/**
 * The box could not wake now, for a reason that clears with time: the fleet
 * has no room (503), it throttles this tenant (429), or it could not fetch the
 * hibernated copy yet (503 `hibernation_fetch_failed`, the copy is intact). A
 * turn waits on all three. A session start fails fast on the last one.
 */
export function isWakeRefusal(err: unknown): err is FleetCapacityError | FleetThrottleError | FleetHttpError {
  return err instanceof FleetCapacityError || err instanceof FleetThrottleError || isHibernationFetchFailed(err);
}

/**
 * The fleet says the box's host does not answer: the gateway refuses at once
 * (503 `host_unresponsive`), or the host took the request and never answered
 * (504 `host_silent`). Other boxes of the fleet can still answer.
 */
export function isHostSilentAnswer(err: unknown): boolean {
  const code = err instanceof FleetCapacityError || err instanceof FleetHttpError || err instanceof FleetDispatchUncertainError
    ? err.code
    : undefined;
  return code === HOST_UNRESPONSIVE || code === HOST_SILENT;
}

/**
 * The fleet's answers while it moves a sleeping box off a full host. The fleet
 * sends them as a capacity 503 (`no_capacity`) on purpose, so only the words
 * tell them apart from a host with no room.
 */
const FLEET_MOVE_MESSAGE = /\b(?:moving|moved|prepared to move) to another host\b/i;

/** The fleet is moving the box to another host, or has just moved it. A retry reaches it when the move ends. */
export function isFleetMoveRefusal(err: unknown): err is FleetCapacityError {
  return err instanceof FleetCapacityError && FLEET_MOVE_MESSAGE.test(err.message);
}

/** Talyn's own request to the fleet timed out. Whether the host or the whole fleet is silent is not known yet. */
export function isFleetTimeout(err: unknown): err is FleetCapacityError {
  return err instanceof FleetCapacityError && err.timedOut;
}

/**
 * A refusal the routes turn into a status and a machine code. Thrown by the
 * workbench services for conditions a person can act on — the workbench is
 * not ready, it is a local one, a path is outside the repository — and never
 * for a fault, which stays a plain Error and a 500.
 */
export class WorkbenchError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details?: { reason: 'reauth' | 'limited' | 'missing' | 'unavailable'; accountIds: string[] },
  ) {
    super(message);
    this.name = 'WorkbenchError';
  }
}

/**
 * A failure the agent can fix in the box: the remote branch has commits the
 * box lacks, a commit failed, or the title is too long. After a turn, Talyn
 * gives it back to the agent instead of ending there.
 */
export class AgentFixablePullRequestError extends WorkbenchError {
  constructor(message: string, status: number, code: string) {
    super(message, status, code);
    this.name = 'AgentFixablePullRequestError';
  }
}

/** A resize the fleet refused for its size. The move fails and the session keeps its box. */
export class SandboxSizeRefusedError extends WorkbenchError {
  constructor(readonly size: SandboxSize, reason: string) {
    super(reason, 409, 'sandbox_size_refused');
    this.name = 'SandboxSizeRefusedError';
  }
}

export const localRuntimeError = (): WorkbenchError =>
  new WorkbenchError(
    'This session runs on your machine; the desktop app does this itself.',
    409,
    'local_runtime',
  );

const NOT_READY_COPY: Record<string, string> = {
  provisioning: 'This session is still starting. Try again in a moment.',
  moving: 'This session is still starting. Try again in a moment.',
  error: 'This session failed to start; retry it.',
  archived: 'This session is archived. Restore it first.',
  ready: 'This session has no sandbox yet.',
};

/** Why a workbench cannot do this now. Never shows the raw status value. */
export const notReadyError = (status: string): WorkbenchError =>
  new WorkbenchError(NOT_READY_COPY[status] ?? 'This session is not ready.', 409, 'not_ready');

/** Refused for a thread: the action needs a repository, and a thread has none. */
export const threadRepositoryError = (): WorkbenchError =>
  new WorkbenchError(
    'A thread has no repository. Start a session on a repository to do this.',
    409,
    'thread_no_repository',
  );

/** Throw {@link threadRepositoryError} for a thread. */
export function refuseThread(row: { kind?: string | null }): void {
  if (row.kind === 'thread') throw threadRepositoryError();
}

/** Refused while the session moves to a new box. A client can retry once the move ends. */
export const movingError = (): WorkbenchError => notReadyError('moving');

/**
 * The deployment variables the fleet still needs, or null when it has what it
 * needs. Reads the environment only; it never calls the fleet. Mirrors
 * `resolveFleetTarget`: a pinned gateway needs its token, and without a gateway
 * the registry path needs `FLEET_API_TOKEN`.
 */
export function fleetDeploymentGap(): string[] | null {
  if (fleetPinnedEndpoint()) return fleetGatewayToken() ? null : ['FLEET_GATEWAY_TOKEN'];
  return fleetApiToken() ? null : ['FLEET_PINNED_ENDPOINT', 'FLEET_GATEWAY_TOKEN'];
}

/** The not-deployed message, with the variables to set. */
export function fleetNotDeployedMessage(): string {
  const missing = fleetDeploymentGap() ?? ['FLEET_PINNED_ENDPOINT', 'FLEET_GATEWAY_TOKEN'];
  return `Talyn Fleet is not configured on this backend: set ${missing.join(' and ')}.`;
}

/** A failure, in words for the person looking at the workbench. Never a private endpoint. */
export function userFacingError(err: unknown): string {
  if (err instanceof WorkbenchError) return err.message;
  if (err instanceof FleetNotDeployedError) return fleetNotDeployedMessage();
  if (isHibernationFetchFailed(err)) return SANDBOX_WAKING_MESSAGE;
  if (err instanceof FleetCapacityError) {
    return err.reason === 'unreachable'
      ? 'The sandbox runners are not reachable right now. Try again shortly.'
      : 'The sandbox runners are all busy. Try again shortly.';
  }
  if (err instanceof FleetRunNotFoundError) return SANDBOX_LOST_MESSAGE;
  if (err instanceof FleetThrottleError) return 'Talyn Fleet is rate limiting requests. Try again shortly.';
  if (err instanceof FleetDispatchUncertainError) return 'Talyn Fleet did not answer in time. Try again shortly.';
  // The fleet's own error text: it names the problem and carries no endpoint.
  if (err instanceof FleetHttpError) return `Talyn Fleet refused the request: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/**
 * A fleet fault as a route answer: a status and a code. Null for an error that
 * is not the fleet's, which stays a 500.
 */
export function fleetErrorAsRefusal(err: unknown): WorkbenchError | null {
  if (err instanceof WorkbenchError) return err;
  if (err instanceof FleetNotDeployedError) return new WorkbenchError(userFacingError(err), 503, 'fleet_not_deployed');
  if (err instanceof FleetRunNotFoundError) return new WorkbenchError(userFacingError(err), 409, 'sandbox_gone');
  if (isHibernationFetchFailed(err)) return new WorkbenchError(userFacingError(err), 503, 'sandbox_waking');
  if (
    err instanceof FleetCapacityError ||
    err instanceof FleetThrottleError ||
    err instanceof FleetDispatchUncertainError ||
    err instanceof FleetHttpError
  ) {
    return new WorkbenchError(userFacingError(err), 503, 'fleet_unavailable');
  }
  return null;
}
