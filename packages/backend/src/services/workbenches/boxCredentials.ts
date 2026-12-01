import type { FleetAgent } from '@talyn/shared';
import { resolveSandboxCredentials } from '../selfHosted/sandboxRun.js';

/** Quota holds expire. A box needs routes for every agent with a valid account. */
export function resolveBoxCredentials(workspaceId: string, agent?: FleetAgent) {
  return resolveSandboxCredentials(workspaceId, {
    agent,
    accountFilter: (account) => !account.reauthRequiredAt,
  });
}
