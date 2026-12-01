import type { GoogleState } from '@talyn/shared';
import type { FleetSandboxPolicy } from './client.js';
import { and, eq, sql } from 'drizzle-orm';
import { ACTIVE_TASK_STATUSES, readCloudTaskMeta, type Task } from '@talyn/shared';
import { getDbClient } from '../../db/client.js';
import { tasks as tasksTable } from '../../db/schema.js';
import { githubService } from '../github.js';
import { resolveRunCredential } from './accountSelection.js';
import { mcpIntegrationSecrets } from '../mcpServers/dispatch.js';

/**
 * Serving an adopted run's credentials back to the host that lost them.
 *
 * # Why the host asks instead of being told
 *
 * A fleet host holds credentials only in memory (fleet spec §12.4), so a fleetd
 * restart loses them and the surviving microVM cannot authenticate anything.
 * The original repair was a push: the backend polls, notices `adopted`, and
 * POSTs them back. That puts the obligation on the party that has to NOTICE,
 * and on 2026-08-05 that chain broke three times in half an hour — a once-per-
 * task guard suppressed one run's second adoption, and a fleetd pegged at 209%
 * CPU made the polls that would have re-credentialed two others time out first.
 * All three ran blind for eighteen minutes and were reported as
 * "guest did not reconnect".
 *
 * The host knows, at a definite moment, that it has lost them. So it asks.
 *
 * # The authorization, which is the whole security story
 *
 * This hands out a workspace's GitHub token and Anthropic key to a caller
 * holding only `FLEET_REPORT_TOKEN` — a deployment-wide secret shared by every
 * host. Without a check, that token would be enough to name any run id and
 * collect the credentials behind it.
 *
 * So the answer is bounded to what the caller already legitimately had: a run
 * this backend itself dispatched, TO THIS HOST, that is still in flight. Then a
 * host can only ever re-obtain credentials it was already holding a moment ago,
 * which makes the pull no more powerful than the push it replaces.
 *
 * `host` is taken from the body rather than the source address on purpose:
 * reports arrive NAT'd (see `FleetHostReport.apiEndpoint`), so the source
 * address is not an identity and treating it as one would be a check that looks
 * like it works.
 */

export interface FleetRunCredentials {
  googleState?: GoogleState;
  googleKey?: string;
  policy?: FleetSandboxPolicy;
  githubToken: string;
  anthropicKey?: string;
  openaiKey?: string;
  repo?: string;
  /**
   * One credential per MCP server, keyed by the server's NAME — which is
   * how the fleet's proxy indexes an integration.
   *
   * The fleet's own adoption path reads that tenant's STORED servers, and ours
   * are inline, so this answer is the only way a restarted host gets them back.
   */
  integrations?: Record<string, string>;
}

/** Why a request was refused, for the route to turn into a status code. */
export type RunCredentialsDenial =
  | 'unknown_run'
  | 'wrong_host'
  | 'run_not_live'
  | 'credentials_unavailable';

export type RunCredentialsResult =
  | { ok: true; credentials: FleetRunCredentials }
  | { ok: false; reason: RunCredentialsDenial };

/**
 * The task statuses for which a run is still legitimately holding credentials.
 *
 * A terminal task has nothing left to authenticate, so serving it credentials
 * would be handing out secrets for work that is over — the difference between
 * "give me back what I was holding" and "give me a key".
 */
const LIVE_TASK_STATUSES = ACTIVE_TASK_STATUSES;

/**
 * Columns this read needs. Explicit because `tasks` carries `transcript`, which
 * is megabytes of conversation log and would be shipped on every credential
 * fetch — the exact `SELECT *` regression the egress rules in CLAUDE.md exist
 * to prevent.
 */
const RUN_CREDENTIAL_COLUMNS = {
  id: tasksTable.id,
  workspaceId: tasksTable.workspaceId,
  repositoryId: tasksTable.repositoryId,
  status: tasksTable.status,
  metadata: tasksTable.metadata,
} as const;

export async function resolveRunCredentials(
  host: string,
  runId: string,
): Promise<RunCredentialsResult> {
  const rows = await getDbClient()
    .select(RUN_CREDENTIAL_COLUMNS)
    .from(tasksTable)
    .where(
      and(
        sql`${tasksTable.metadata} -> 'cloudTask' ->> 'remoteTaskId' = ${runId}`,
        eq(sql`${tasksTable.metadata} -> 'cloudTask' ->> 'provider'`, 'selfhosted'),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row) {
    // Not a task. A workbench's long-lived box is the other thing this backend
    // creates, and it is bound by the same rules — see the function it calls.
    // Imported lazily: the workbench services import this module's types.
    if (runId.startsWith('talyn-wb-')) {
      const { resolveWorkbenchRunCredentials } = await import('../workbenches/runCredentials.js');
      return resolveWorkbenchRunCredentials(host, runId);
    }
    return { ok: false, reason: 'unknown_run' };
  }

  const cloud = readCloudTaskMeta({ metadata: row.metadata as Record<string, unknown> | null });
  const extra = (cloud?.extra ?? {}) as {
    host?: string;
    repo?: string;
    llm?: string;
    model?: string;
    accountId?: string;
  };

  // The host must be the one this run was dispatched to. A run with no recorded
  // host is refused rather than allowed: an unknown host is not a match, and
  // defaulting to "anyone" here is precisely the hole this check exists to
  // close.
  if (!extra.host || extra.host !== host) return { ok: false, reason: 'wrong_host' };

  if (!(LIVE_TASK_STATUSES as readonly string[]).includes(row.status)) {
    return { ok: false, reason: 'run_not_live' };
  }

  const githubToken = await githubService.getVerifiedAccessToken(row.workspaceId);
  // No GitHub token means the workspace disconnected GitHub mid-run. Refusing
  // is right: an answer with an empty token would close the proxy's
  // credentials-ready gate on nothing, turning its wait into an immediate
  // failure — worse than either waiting or failing honestly.
  if (!githubToken) return { ok: false, reason: 'credentials_unavailable' };

  // THE KEY FOR THE VENDOR THIS RUN WAS DISPATCHED ON, and only that one.
  //
  // This used to answer with both keys when the workspace held both, on the
  // argument that the host's own route table decides which is spent so scoping
  // here would only re-derive something the host already knows. That was true
  // of the spending and wrong about everything else: it hands a host a
  // credential the run has no route to use, on a pull authorized by a
  // deployment-wide token — the smallest answer is the right one when the
  // question is "give me back what I was holding".
  //
  // It also matters now that a Codex credential is REFRESHED on our side.
  // `getSelfHostedCredentials` returns a token that is fresh as of this call,
  // which is exactly what a host that has been restarted needs; serving the
  // other vendor's alongside it would just widen what a stale answer leaks.
  //
  // A row with no `llm` predates the field and is an Anthropic run — nothing
  // could dispatch an OpenAI model before it existed. Answering with the Claude
  // key is therefore the fact, not a fallback.
  //
  // And the ACCOUNT the run was dispatched on (or hot-swapped to), so a host
  // that lost its credentials gets back the one it was holding. Only a deleted
  // account, or one that needs a reconnect, is chosen again.
  if (extra.llm === 'google') return { ok: false, reason: 'credentials_unavailable' };
  const openai = extra.llm === 'openai';
  const agentKey = (
    await resolveRunCredential(row.workspaceId, openai ? 'codex' : 'claude', {
      recordedAccountId: extra.accountId,
      model: extra.model,
    })
  )?.token;

  // No credential is a REFUSAL, not an answer without one. The gateway fills an
  // absent key from its tenant's sealed custody, so answering `ok` with the key
  // omitted is a route to spending somebody else's subscription. The push path
  // (`poller.recredential`) already refuses here; this used to say yes.
  if (!agentKey) {
    console.warn(
      `[fleet] run credentials refused: workspace has no ` +
      `${openai ? 'OpenAI' : 'Anthropic'} credential for this run`
    );
    return { ok: false, reason: 'credentials_unavailable' };
  }

  // AND THE TOOL SERVERS, for the same reason the push path sends them.
  //
  // An inline MCP server's secret is never persisted at the fleet, so this
  // answer is the only way a restarted host gets one back. Omitting it leaves
  // the box with its MCP routes and no credentials on them, which reads from
  // inside as every vendor refusing it at once.
  //
  // Unlike the LLM key above, an empty map is NOT a refusal: a workspace with
  // no MCP servers is the ordinary case, and the run is perfectly usable
  // without them.
  const integrations = await mcpIntegrationSecrets({
    workspaceId: row.workspaceId,
    metadata: row.metadata as Task['metadata'],
    repositoryId: row.repositoryId,
  });

  return {
    ok: true,
    credentials: {
      githubToken,
      policy: { credentials: openai ? { anthropic: 'none', google: 'none' } : { openai: 'none', google: 'none' } },
      ...(openai ? { openaiKey: agentKey } : { anthropicKey: agentKey }),
      ...(extra.repo ? { repo: extra.repo } : {}),
      ...(Object.keys(integrations).length > 0 ? { integrations } : {}),
    },
  };
}
