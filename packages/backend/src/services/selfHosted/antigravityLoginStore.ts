import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { AntigravityLoginStatus } from '@talyn/shared';
import { getDbClient, runInScopedDb } from '../../db/client.js';
import { integrations } from '../../db/schema.js';

export interface PendingAntigravityLogin extends AntigravityLoginStatus {
  loginId: string;
  workspaceId: string;
  accountId?: string;
  box: string;
  endpoint?: string;
  gateway?: boolean;
  expiresAt: number;
  completing?: boolean;
  retired?: boolean;
}

const columns = { login: sql<PendingAntigravityLogin>`${integrations.config}->'antigravityLogin'` };
const whereLogin = (workspaceId: string, loginId?: string) => and(
  eq(integrations.workspaceId, workspaceId), eq(integrations.type, 'selfhosted'),
  ...(loginId ? [sql`${integrations.config}->'antigravityLogin'->>'loginId' = ${loginId}`] : []),
);

export async function saveAntigravityLogin(login: PendingAntigravityLogin): Promise<void> {
  // Keep replaced boxes until expiry. A slow create can finish after cancellation.
  const config = sql`COALESCE(${integrations.config}, '{}'::jsonb)`;
  const retired = sql`COALESCE(${config}->'antigravityLoginCleanup', '{}'::jsonb) ||
    CASE WHEN ${config}->'antigravityLogin'->>'loginId' IS NOT NULL
      THEN jsonb_build_object(${config}->'antigravityLogin'->>'loginId', ${config}->'antigravityLogin')
      ELSE '{}'::jsonb END`;
  await getDbClient().insert(integrations).values({
    id: randomUUID(), workspaceId: login.workspaceId, type: 'selfhosted', enabled: true,
    config: { antigravityLogin: login }, createdAt: new Date(), updatedAt: new Date(),
  }).onConflictDoUpdate({
    target: [integrations.workspaceId, integrations.type],
    set: { config: sql`jsonb_set(jsonb_set(${config}, '{antigravityLoginCleanup}', ${retired}),
      '{antigravityLogin}', ${JSON.stringify(login)}::jsonb)`, updatedAt: new Date() },
  });
}

export async function getAntigravityLogin(workspaceId: string, loginId?: string): Promise<PendingAntigravityLogin | null> {
  const [row] = await getDbClient().select(columns).from(integrations).where(whereLogin(workspaceId, loginId)).limit(1);
  return row?.login ?? null;
}

export async function claimAntigravityLogin(workspaceId: string, loginId: string): Promise<boolean> {
  const rows = await getDbClient().update(integrations).set({
    config: sql`jsonb_set(${integrations.config}, '{antigravityLogin}', (${integrations.config}->'antigravityLogin') || '{"completing":true,"stage":"saving","url":null}'::jsonb)`,
  }).where(and(whereLogin(workspaceId, loginId),
    sql`COALESCE(${integrations.config}->'antigravityLogin'->>'completing', 'false') = 'false'`,
    sql`COALESCE(${integrations.config}->'antigravityLogin'->>'stage', 'ready') = 'ready'`,
    sql`(${integrations.config}->'antigravityLogin'->>'expiresAt')::bigint > ${Date.now()}`))
    .returning({ id: integrations.id });
  return rows.length > 0;
}

export async function deleteAntigravityLogin(workspaceId: string, loginId: string): Promise<void> {
  const config = sql`CASE WHEN ${integrations.config}->'antigravityLogin'->>'loginId' = ${loginId}
    THEN ${integrations.config} - 'antigravityLogin' ELSE ${integrations.config} END`;
  await getDbClient().update(integrations).set({
    config: sql`jsonb_set(${config}, '{antigravityLoginCleanup}',
      COALESCE(${config}->'antigravityLoginCleanup', '{}'::jsonb) - ${loginId}::text)`,
  }).where(whereLogin(workspaceId));
}

export async function expiredAntigravityLogins(): Promise<PendingAntigravityLogin[]> {
  const now = Date.now();
  const rows = await getDbClient().select(columns).from(integrations).where(and(
    eq(integrations.type, 'selfhosted'),
    sql`(${integrations.config}->'antigravityLogin'->>'expiresAt')::bigint <= ${now}`,
  ));
  const retired = await getDbClient().select({ logins: sql<PendingAntigravityLogin[]>`(
    SELECT COALESCE(jsonb_agg(value), '[]'::jsonb)
    FROM jsonb_each(COALESCE(${integrations.config}->'antigravityLoginCleanup', '{}'::jsonb))
    WHERE (value->>'expiresAt')::bigint <= ${now}
  )` }).from(integrations).where(and(eq(integrations.type, 'selfhosted'),
    sql`${integrations.config} ? 'antigravityLoginCleanup'`));
  return [...rows.map((row) => row.login), ...retired.flatMap((row) => row.logins.map((login) => ({ ...login, retired: true })))];
}

export async function updateAntigravityLogin(
  workspaceId: string, loginId: string, patch: Partial<PendingAntigravityLogin>,
): Promise<boolean> {
  const rows = await getDbClient().update(integrations).set({
    config: sql`jsonb_set(${integrations.config}, '{antigravityLogin}', (${integrations.config}->'antigravityLogin') || ${JSON.stringify(patch)}::jsonb)`,
  }).where(and(whereLogin(workspaceId, loginId),
    sql`COALESCE(${integrations.config}->'antigravityLogin'->>'stage', 'ready') NOT IN ('connected', 'failed', 'canceled')`))
    .returning({ id: integrations.id });
  return rows.length > 0;
}

// Only database work belongs in this callback. Cancellation uses the same row lock.
export async function finishAntigravityLogin(
  workspaceId: string, loginId: string, saveAccount: () => Promise<string>,
): Promise<boolean> {
  return getDbClient().transaction((tx) => runInScopedDb(tx, async () => {
    const [row] = await tx.select(columns).from(integrations).where(whereLogin(workspaceId, loginId)).for('update');
    if (row?.login.stage !== 'saving' || row.login.expiresAt <= Date.now()) return false;
    const accountId = await saveAccount();
    return updateAntigravityLogin(workspaceId, loginId, { stage: 'connected', accountId });
  }));
}
