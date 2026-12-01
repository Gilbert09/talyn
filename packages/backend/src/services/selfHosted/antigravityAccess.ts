import { workspaceHasFeature } from '../featureFlags.js';
import { WorkbenchError } from '../workbenches/errors.js';

export async function requireAntigravity(workspaceId: string): Promise<void> {
  if (!(await workspaceHasFeature('antigravity', workspaceId)).enabled) {
    throw new WorkbenchError('Antigravity is not enabled for this workspace.', 403, 'antigravity_disabled');
  }
}
