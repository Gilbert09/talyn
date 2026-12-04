import { randomUUID } from 'node:crypto';
import type { GoogleState } from '@talyn/shared';
import { decryptString, encryptString } from '../tokenCrypto.js';
import { getFleetAccount, updateAntigravityLoginState, type FleetAccountUsage, type FleetAccountWithCredential, type StoredAntigravityLogin } from './accounts.js';
import { antigravityStateHash, readAntigravityState } from './antigravityLogin.js';
import { FleetClient } from './client.js';
import { resolveFleetTarget } from './credentials.js';
import { parseAntigravityUsage } from './usage.js';

export async function refreshAntigravityUsage(account: FleetAccountWithCredential): Promise<FleetAccountUsage | null> {
  const { workspaceId, id } = account;
  const previous = account.credential as StoredAntigravityLogin;
  let credential = previous;
  const fetchedAt = new Date().toISOString();
  let usage: FleetAccountUsage = { fetchedAt, error: 'Could not check Antigravity usage' };

  try {
    const googleState = JSON.parse(decryptString(previous.stateEnc)) as GoogleState;
    const target = await resolveFleetTarget(workspaceId);
    if (!target) return account.usage;
    const client = new FleetClient(target.endpoint, target.token);
    const box = `talyn-agy-usage-${randomUUID()}`;
    try {
      await client.createSandbox({
        id: box, workspaceId, provider: 'google', googleState, memMib: 4096, milliVcpu: 1000, idleTtlSec: 60,
        policy: { credentials: { github: 'none', anthropic: 'none', openai: 'none' }, egress: { mode: 'proxy' } },
      });
      const outcome = await client.quietExec(box, {
        cmd: ['agy', '-p', '/usage', '--output-format', 'json', '--print-timeout', '15s'],
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        cwd: '/tmp',
        timeoutMs: 20_000,
      });
      if (outcome.kind === 'quiet' && outcome.result.exitCode === 0 && !outcome.result.truncated && !outcome.result.timedOut) {
        const windows = parseAntigravityUsage(outcome.result.stdout);
        usage = windows ? { fetchedAt, windows } : { fetchedAt, error: 'Antigravity did not report quota' };
      }
      const freshState = await readAntigravityState(client, box).catch(() => null);
      if (freshState && antigravityStateHash(freshState) !== antigravityStateHash(googleState)) {
        credential = { stateEnc: encryptString(JSON.stringify(freshState)) };
      }
    } finally {
      await client.deleteSandbox(box).catch(() => { console.warn('[antigravity-usage] could not delete sandbox', box); });
    }
  } catch {
    // Keep CLI and fleet error details out of the account response.
  }

  // A reconnect or a session can write new login state while the check runs.
  const saved = await updateAntigravityLoginState(workspaceId, id, previous, credential, usage);
  return saved ? usage : (await getFleetAccount(id))?.usage ?? null;
}
