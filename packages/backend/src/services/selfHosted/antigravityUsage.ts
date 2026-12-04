import { randomUUID } from 'node:crypto';
import { antigravityAuthenticationRequired, type GoogleState } from '@talyn/shared';
import { decryptString, encryptString } from '../tokenCrypto.js';
import { execOutputData } from '../workbenches/execFraming.js';
import { getFleetAccount, updateAntigravityLoginState, type FleetAccountUsage, type FleetAccountWithCredential, type StoredAntigravityLogin } from './accounts.js';
import { antigravityStateHash, readAntigravityState } from './antigravityLogin.js';
import { FleetClient, type FleetExecOutcome } from './client.js';
import { resolveFleetTarget } from './credentials.js';
import { antigravityReport, parseAntigravityUsage } from './usage.js';

// A new box starts the CLI cold, refreshes the Google token and then asks for quota.
const PRINT_TIMEOUT_SEC = 45;
const EXEC_TIMEOUT_MS = 60_000;

export const ANTIGRAVITY_USAGE_COMMAND = ['agy', '-p', '/usage', '--output-format', 'json', '--print-timeout', `${PRINT_TIMEOUT_SEC}s`];

const USAGE_ERRORS = {
  failed: 'Could not check Antigravity usage',
  noQuota: 'Antigravity did not report quota',
  signIn: 'Antigravity sign-in expired. Reconnect this account',
  timeout: 'Antigravity took too long to report usage',
} as const;

interface UsageCheck {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export async function refreshAntigravityUsage(account: FleetAccountWithCredential): Promise<FleetAccountUsage | null> {
  const { workspaceId, id } = account;
  const previous = account.credential as StoredAntigravityLogin;
  let credential = previous;
  const fetchedAt = new Date().toISOString();
  let usage: FleetAccountUsage = { fetchedAt, error: USAGE_ERRORS.failed };

  try {
    const googleState = JSON.parse(decryptString(previous.stateEnc)) as GoogleState;
    const target = await resolveFleetTarget(workspaceId);
    if (!target) return account.usage;
    const client = new FleetClient(target.endpoint, target.token);
    const box = `talyn-agy-usage-${randomUUID()}`;
    try {
      await client.createSandbox({
        id: box, workspaceId, provider: 'google', googleState, memMib: 4096, milliVcpu: 1000, idleTtlSec: 120,
        policy: { credentials: { github: 'none', anthropic: 'none', openai: 'none' }, egress: { mode: 'proxy' } },
      });
      const outcome = await client.quietExec(box, {
        cmd: ANTIGRAVITY_USAGE_COMMAND,
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        cwd: '/tmp',
        timeoutMs: EXEC_TIMEOUT_MS,
      });
      const check = usageCheck(outcome);
      const windows = parseAntigravityUsage(check.stdout);
      if (windows) {
        usage = { fetchedAt, windows };
      } else {
        usage = { fetchedAt, error: usageError(check) };
        console.warn('[antigravity-usage] no quota', { accountId: id, exitCode: check.exitCode, timedOut: check.timedOut,
          stdout: diagnosticTail(check.stdout), stderr: diagnosticTail(check.stderr) });
      }
      const freshState = await readAntigravityState(client, box).catch(() => null);
      if (freshState && antigravityStateHash(freshState) !== antigravityStateHash(googleState)) {
        credential = { stateEnc: encryptString(JSON.stringify(freshState)) };
      }
    } finally {
      await client.deleteSandbox(box).catch(() => { console.warn('[antigravity-usage] could not delete sandbox', box); });
    }
  } catch (err) {
    // The account response keeps a fixed message. The log keeps the cause.
    console.warn('[antigravity-usage] check failed', { accountId: id, error: err instanceof Error ? err.message : String(err) });
  }

  // A reconnect or a session can write new login state while the check runs.
  const saved = await updateAntigravityLoginState(workspaceId, id, previous, credential, usage);
  return saved ? usage : (await getFleetAccount(id))?.usage ?? null;
}

function usageCheck(outcome: FleetExecOutcome): UsageCheck {
  if (outcome.kind === 'quiet') {
    const { stdout, stderr, exitCode, timedOut, truncated } = outcome.result;
    return { stdout: truncated ? '' : stdout, stderr, exitCode, timedOut: timedOut === true };
  }
  // A fleet without quiet exec answers with ring events: the output lines and the exit.
  const lines: string[] = [];
  let exitCode: number | null = null;
  let timedOut = false;
  for (const ev of outcome.frame.events) {
    const line = execOutputData(ev);
    if (line !== null) lines.push(line);
    const e = ev.event as { type?: unknown; raw?: { exitCode?: unknown; timedOut?: unknown } };
    if (e?.type === 'exec_exit') {
      if (typeof e.raw?.exitCode === 'number') exitCode = e.raw.exitCode;
      if (e.raw?.timedOut === true) timedOut = true;
    }
  }
  return { stdout: lines.join('\n'), stderr: '', exitCode, timedOut };
}

function usageError(check: UsageCheck): string {
  const report = antigravityReport(check.stdout);
  const reportError = typeof report?.error === 'string' ? report.error : '';
  const output = `${check.stdout}\n${check.stderr}\n${reportError}`;
  // Signed out with no stdin, agy prints a sign-in link and waits for a login that cannot come.
  if (antigravityAuthenticationRequired(output) || /\bWaiting for authentication\b/i.test(output)) return USAGE_ERRORS.signIn;
  if (check.timedOut || check.exitCode === 124 || /\btimed? ?out\b|deadline exceeded/i.test(reportError)) return USAGE_ERRORS.timeout;
  if (report?.status === 'SUCCESS' || check.exitCode === 0) return USAGE_ERRORS.noQuota;
  return USAGE_ERRORS.failed;
}

/** The end of the CLI output for the server log, without sign-in links. */
function diagnosticTail(text: string): string {
  return text.replace(/https?:\/\/\S+/g, '<url>').slice(-1000);
}
