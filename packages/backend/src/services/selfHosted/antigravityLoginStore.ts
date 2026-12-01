import { and, eq, sql } from 'drizzle-orm';
import { getDbClient } from '../../db/client.js';
import { integrations } from '../../db/schema.js';
import { patchSelfHostedConfig } from './credentials.js';

export interface PendingAntigravityLogin {
  loginId: string;
  workspaceId: string;
  accountId?: string;
  box: string;
  endpoint: string;
  gateway: boolean;
  expiresAt: number;
  completing?: boolean;
}

const columns = { login: sql<PendingAntigravityLogin>`${integrations.config}->'antigravityLogin'` };
const whereLogin = (workspaceId: string, loginId?: string) => and(
  eq(integrations.workspaceId, workspaceId), eq(integrations.type, 'selfhosted'),
  ...(loginId ? [sql`${integrations.config}->'antigravityLogin'->>'loginId' = ${loginId}`] : []),
);

export async function saveAntigravityLogin(login: PendingAntigravityLogin): Promise<void> {
  await patchSelfHostedConfig(login.workspaceId, { antigravityLogin: login });
}

export async function getAntigravityLogin(workspaceId: string, loginId?: string): Promise<PendingAntigravityLogin | null> {
  const [row] = await getDbClient().select(columns).from(integrations).where(whereLogin(workspaceId, loginId)).limit(1);
  return row?.login ?? null;
}

export async function claimAntigravityLogin(workspaceId: string, loginId: string): Promise<boolean> {
  const rows = await getDbClient().update(integrations).set({
    config: sql`jsonb_set(${integrations.config}, '{antigravityLogin,completing}', 'true'::jsonb)`,
  }).where(and(whereLogin(workspaceId, loginId),
    sql`COALESCE(${integrations.config}->'antigravityLogin'->>'completing', 'false') = 'false'`,
    sql`(${integrations.config}->'antigravityLogin'->>'expiresAt')::bigint > ${Date.now()}`))
    .returning({ id: integrations.id });
  return rows.length > 0;
}

export async function deleteAntigravityLogin(workspaceId: string, loginId: string): Promise<void> {
  await getDbClient().update(integrations).set({ config: sql`${integrations.config} - 'antigravityLogin'` })
    .where(whereLogin(workspaceId, loginId));
}

export async function expiredAntigravityLogins(): Promise<PendingAntigravityLogin[]> {
  const rows = await getDbClient().select(columns).from(integrations).where(and(
    eq(integrations.type, 'selfhosted'),
    sql`(${integrations.config}->'antigravityLogin'->>'expiresAt')::bigint <= ${Date.now()}`,
  ));
  return rows.map((row) => row.login);
}
