import { rankingBatchSchema } from '../services/reviewPriority/captureSchema.js';
import { disableRankingCollection, resumeRankingCollection, storeRankingEvents } from '../services/reviewPriority/collection.js';
import { Router, type Request, type Response } from 'express';
import { v4 as uuid } from 'uuid';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDbClient, type Database } from '../db/client.js';
import {
  workspaces as workspacesTable,
  workbenches as workbenchesTable,
  repositories as repositoriesTable,
  integrations as integrationsTable,
} from '../db/schema.js';
import { assertUser, handleAccessError, requireWorkspaceAccess } from '../middleware/auth.js';
import { isFeatureEnabled } from '../services/featureFlags.js';
import { githubService } from '../services/github.js';
import { readReviewRankPayload } from '../services/reviewPriority/trainer.js';
import {
  assertCanEnableAutoKeepDefault,
  assertCanEnableAutoReview,
} from '../services/billing/entitlements.js';
import { ensureDefaultWorkspace } from '../services/workspaceBootstrap.js';
import { userMayUseWorkbenches } from '../services/workbenches/access.js';
import { contextAttention } from '../services/workbenches/attention.js';
import {
  getWorkspaceSandboxSetup,
  putWorkspaceSandboxSetup,
  retrySetupStep,
  SetupListError,
} from '../services/workbenches/setupLayers.js';
import { checkCustomReviewers } from '../services/codeReview/reviewerSkills.js';
import {
  PROMPT_KINDS,
  validatePromptTemplate,
  validatePRFilters,
  type Workspace,
  type WorkspaceLogo,
  type Repository,
  type WorkspaceIntegrations,
  type CreateWorkspaceRequest,
  type UpdateWorkspaceRequest,
  type ReorderWorkspacesRequest,
  type ApiResponse,
  type PromptKind,
  type PromptTemplateOverride,
  type PutWorkspaceSandboxSetupInput,
  CodeReviewRequestError,
  codeReviewReviewersProblem,
  codeReviewSettingsPatch,
  normaliseBranchPrefix,
  isMemoryReviewCadence,
  MEMORY_REVIEW_CADENCES,
  normaliseAutoArchiveIdleDays,
  normaliseFleetSwitchAtPercent,
  normaliseFleetAgentOrder,
  resolveCodeReviewSettings,
  type CodeReviewSettings,
  type PromptTemplateSettings,
  type WorkspaceSettings,
  DEFAULT_MERGE_QUEUE_MODE,
  type PrivateConnector,
  type PrivatePeersResponse,
  type ContextAttentionCounts,
} from '@talyn/shared';
import {
  deletePrivateConnector,
  getPrivateConnector,
  listPrivatePeers,
  mapPrivateRoutesError,
  replacePrivateRoutes,
  startPrivateConnector,
  validatePrivateRoutes,
  workspaceMayUsePrivateRoutes,
} from '../services/selfHosted/privateRoutes.js';

// Uploaded logos are stored inline as data URLs on the workspace row, so cap
// them. The desktop downscales before sending, which lands well under this;
// the cap just guards against an oversized/abusive payload.
const MAX_LOGO_DATA_URL_BYTES = 512 * 1024;

/**
 * Validate + normalise an untrusted logo from the request body. Throws on a
 * bad shape so the route can 400. `identicon` carries a small seed string;
 * `image` carries a `data:image/...` URL within the size cap.
 */
function validateLogo(raw: unknown): WorkspaceLogo {
  if (!raw || typeof raw !== 'object') throw new Error('logo must be an object');
  const l = raw as { kind?: unknown; seed?: unknown; dataUrl?: unknown };
  if (l.kind === 'identicon') {
    if (typeof l.seed !== 'string' || l.seed.length === 0 || l.seed.length > 200) {
      throw new Error('logo seed must be a non-empty string under 200 chars');
    }
    return { kind: 'identicon', seed: l.seed };
  }
  if (l.kind === 'image') {
    if (typeof l.dataUrl !== 'string' || !l.dataUrl.startsWith('data:image/')) {
      throw new Error('logo image must be a data:image/ URL');
    }
    if (l.dataUrl.length > MAX_LOGO_DATA_URL_BYTES) {
      throw new Error('logo image is too large');
    }
    return { kind: 'image', dataUrl: l.dataUrl };
  }
  throw new Error('logo kind must be "identicon" or "image"');
}

/** A fresh auto-generated identicon logo. */
function generatedLogo(): WorkspaceLogo {
  return { kind: 'identicon', seed: uuid() };
}

/**
 * `autoApprove` switches on an IRREVERSIBLE outward-facing action: the queue
 * finalizes visual-review runs, which rewrites the baseline committed to the
 * PR branch. So it is type-checked strictly rather than coerced — a stray
 * `"false"` string is truthy in JS, and enabling this by accident is not a
 * mistake anyone can take back.
 */
function validateVisualReview(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('settings.visualReview must be an object');
  }
  const { autoApprove, projectId, ...rest } = value as Record<string, unknown>;
  const unknown = Object.keys(rest);
  if (unknown.length > 0) {
    throw new Error(`Unknown settings.visualReview key "${unknown[0]}"`);
  }
  if (autoApprove !== undefined && typeof autoApprove !== 'boolean') {
    throw new Error('settings.visualReview.autoApprove must be a boolean');
  }
  if (projectId !== undefined && (typeof projectId !== 'string' || !/^\d+$/.test(projectId))) {
    throw new Error('settings.visualReview.projectId must be a numeric string');
  }
}

// Validated per-kind patch, nulls kept: the merge itself happens in SQL so
// two concurrent PATCHes cannot clobber each other's kinds.
function promptSettingsPatch(patch: unknown): PromptTemplateSettings {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('settings.prompts must be an object');
  }
  const next: PromptTemplateSettings = {};
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (!(PROMPT_KINDS as string[]).includes(key)) {
      throw new Error(`Unknown prompt kind "${key}"`);
    }
    const kind = key as PromptKind;
    if (value === null) {
      next[kind] = null;
      continue;
    }
    if (!value || typeof value !== 'object') {
      throw new Error(`settings.prompts.${kind} must be an object or null`);
    }
    const o = value as Partial<PromptTemplateOverride>;
    if (typeof o.template !== 'string') {
      throw new Error(`settings.prompts.${kind}.template must be a string`);
    }
    const validation = validatePromptTemplate(kind, o.template);
    if (!validation.ok) {
      throw new Error(`Invalid ${kind} prompt: ${validation.errors.join(' ')}`);
    }
    if (typeof o.basedOnHash !== 'string' || !/^[0-9a-f]{8}$/.test(o.basedOnHash)) {
      throw new Error(`settings.prompts.${kind}.basedOnHash must be an 8-char hex hash`);
    }
    next[kind] = { template: o.template, basedOnHash: o.basedOnHash, updatedAt: new Date().toISOString() };
  }
  return next;
}

// jsonb `||` merges the top level in the row itself; prompts merge one level
// deeper, and jsonb_strip_nulls turns a `null` kind into a reset.
function mergedSettingsSql(
  patch: Partial<WorkspaceSettings>,
  prompts: PromptTemplateSettings | undefined,
  codeReview: CodeReviewSettings | undefined
) {
  const rest = { ...patch };
  delete rest.prompts;
  delete rest.codeReview;
  let merged = sql`${workspacesTable.settings} || ${JSON.stringify(rest)}::jsonb`;
  if (prompts) {
    merged = sql`jsonb_set(
      ${merged},
      '{prompts}',
      jsonb_strip_nulls(
        CASE WHEN jsonb_typeof(${workspacesTable.settings} -> 'prompts') = 'object'
          THEN ${workspacesTable.settings} -> 'prompts' ELSE '{}'::jsonb END
        || ${JSON.stringify(prompts)}::jsonb
      )
    )`;
  }
  // Code review gets the same one-level-deeper treatment, and it NEEDS it: the
  // settings card has four independent controls, so a top-level `||` of
  // `{ codeReview: { preset } }` would replace the whole object and silently drop
  // the other three. Four checkboxes each doing read-modify-write would also race
  // each other between two open clients; merging server-side removes both problems.
  if (codeReview) {
    merged = sql`jsonb_set(
      ${merged},
      '{codeReview}',
      CASE WHEN jsonb_typeof(${workspacesTable.settings} -> 'codeReview') = 'object'
        THEN ${workspacesTable.settings} -> 'codeReview' ELSE '{}'::jsonb END
      || ${JSON.stringify(codeReview)}::jsonb
    )`;
  }
  return merged;
}

export function workspaceRoutes(): Router {
  const router = Router();

  async function gatePrivateRoutes(req: Request, res: Response): Promise<boolean> {
    try {
      await requireWorkspaceAccess(req, req.params.id);
    } catch (error) {
      handleAccessError(error, res);
      return false;
    }
    if (!(await workspaceMayUsePrivateRoutes(req.params.id))) {
      res.status(403).json({
        success: false,
        error: 'Private routes are not available for this workspace.',
        code: 'private_routes_unavailable',
      });
      return false;
    }
    return true;
  }

  function privateRoutesFailure(error: unknown, res: Response): void {
    const mapped = mapPrivateRoutesError(error);
    res.status(mapped.status).json({ success: false, error: mapped.message, code: mapped.code });
  }

  router.get('/', async (req, res) => {
    const user = assertUser(req);
    const db = getDbClient();
    // Every owner has at least one workspace, minted here on first sight rather
    // than asked for during onboarding. Doing it on the list is what makes it
    // true for every client without any of them knowing — they all list
    // workspaces on boot. No-ops once one exists.
    await ensureDefaultWorkspace(user.id);
    const rows = await db
      .select()
      .from(workspacesTable)
      .where(eq(workspacesTable.ownerId, user.id))
      .orderBy(sql`${workspacesTable.position} asc nulls last`, workspacesTable.name, workspacesTable.id);
    const relations = await loadWorkspaceRelations(db, rows.map((r) => r.id));
    res.json({
      success: true,
      data: rows.map((r) => rowToWorkspace(r, relations)),
    } as ApiResponse<Workspace[]>);
  });

  // The owner's order for the workspace list, from a drag in the context rail.
  // The body lists workspace ids in the new order. A workspace of mine that the
  // list leaves out goes after the listed ones.
  router.put('/order', async (req, res) => {
    const user = assertUser(req);
    const ids = (req.body as Partial<ReorderWorkspacesRequest> | undefined)?.workspaceIds;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string') || new Set(ids).size !== ids.length) {
      return res.status(400).json({ success: false, error: 'workspaceIds must be a list of unique workspace ids' });
    }
    const db = getDbClient();
    const owned = await db
      .select({ id: workspacesTable.id })
      .from(workspacesTable)
      .where(eq(workspacesTable.ownerId, user.id));
    const ownedIds = new Set(owned.map((r) => r.id));
    if (ids.some((id) => !ownedIds.has(id))) {
      return res.status(404).json({ success: false, error: 'Workspace not found' });
    }
    // One statement, so a second drag in flight cannot interleave with this one.
    const order = sql`ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[]`;
    await db
      .update(workspacesTable)
      .set({ position: sql`array_position(${order}, ${workspacesTable.id}) - 1` })
      .where(eq(workspacesTable.ownerId, user.id));
    res.json({ success: true, data: null } as ApiResponse<null>);
  });

  // The context rail's badges. Before `/:id`, which would read "attention" as an id.
  router.get('/attention', async (req, res) => {
    const user = assertUser(req);
    const empty: ContextAttentionCounts = { workspaces: {}, spaces: {}, workspaceSpaces: {}, sessions: {}, sessionContexts: {} };
    if (!(await userMayUseWorkbenches({ distinctId: user.id, email: user.email }))) {
      return res.json({ success: true, data: empty } as ApiResponse<ContextAttentionCounts>);
    }
    const counts = await contextAttention(getDbClient(), user.id);
    // Space counts only for a caller who can see spaces.
    if (!(await isFeatureEnabled('spaces', { distinctId: user.id, email: user.email }))) {
      counts.spaces = {};
      counts.workspaceSpaces = {};
    }
    res.json({ success: true, data: counts } as ApiResponse<ContextAttentionCounts>);
  });

  router.get('/:id', async (req, res) => {
    const user = assertUser(req);
    const db = getDbClient();
    const rows = await db
      .select()
      .from(workspacesTable)
      .where(and(eq(workspacesTable.id, req.params.id), eq(workspacesTable.ownerId, user.id)))
      .limit(1);
    if (!rows[0]) {
      return res.status(404).json({ success: false, error: 'Workspace not found' });
    }
    const relations = await loadWorkspaceRelations(db, [rows[0].id]);
    res.json({
      success: true,
      data: rowToWorkspace(rows[0], relations),
    } as ApiResponse<Workspace>);
  });

  router.post('/:id/private-connector', async (req, res) => {
    if (!(await gatePrivateRoutes(req, res))) return;
    try {
      const connector = await startPrivateConnector(req.params.id);
      res.json({ success: true, data: connector } as ApiResponse<PrivateConnector>);
    } catch (error) {
      privateRoutesFailure(error, res);
    }
  });

  router.get('/:id/private-connector', async (req, res) => {
    if (!(await gatePrivateRoutes(req, res))) return;
    try {
      const connector = await getPrivateConnector(req.params.id);
      res.json({ success: true, data: connector } as ApiResponse<PrivateConnector>);
    } catch (error) {
      privateRoutesFailure(error, res);
    }
  });

  router.get('/:id/private-connector/peers', async (req, res) => {
    if (!(await gatePrivateRoutes(req, res))) return;
    try {
      const peers = await listPrivatePeers(req.params.id);
      res.json({ success: true, data: { peers } } as ApiResponse<PrivatePeersResponse>);
    } catch (error) {
      privateRoutesFailure(error, res);
    }
  });

  router.put('/:id/private-connector/routes', async (req, res) => {
    if (!(await gatePrivateRoutes(req, res))) return;
    try {
      const routes = validatePrivateRoutes((req.body as { routes?: unknown } | null)?.routes);
      const connector = await replacePrivateRoutes(req.params.id, routes);
      res.json({ success: true, data: connector } as ApiResponse<PrivateConnector>);
    } catch (error) {
      privateRoutesFailure(error, res);
    }
  });

  router.delete('/:id/private-connector', async (req, res) => {
    if (!(await gatePrivateRoutes(req, res))) return;
    try {
      await deletePrivateConnector(req.params.id);
      res.json({ success: true, data: undefined } as ApiResponse<void>);
    } catch (error) {
      privateRoutesFailure(error, res);
    }
  });

  /**
   * The per-viewer ranking model behind the Reviews tab's Priority sort.
   *
   * Read on workspace load and held in the PR store, because scoring is
   * CLIENT-SIDE: the ordering re-runs on every keystroke in the filter box and
   * on every poll, and a round-trip per sort is not viable. The payload is the
   * aggregates plus five weights — tens of KB at most.
   *
   * Never throws for a refused or absent model, and that is deliberate rather
   * than lax. It is fetched while painting the Reviews page, so a 500 here
   * would blank the list rather than degrade its ordering — and the ordering
   * works perfectly well without a model, which is the entire point of the
   * shipped prior. "No model yet" is a normal state.
   */
  router.post('/:id/review-ranking-events', async (req, res) => {
    try { await requireWorkspaceAccess(req, req.params.id); }
    catch (error) { return handleAccessError(error, res); }
    const parsed = rankingBatchSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, error: 'Invalid ranking events' });
    const user = assertUser(req);
    if (!parsed.data.enabled) {
      await disableRankingCollection(getDbClient(), user.id);
      return res.json({ success: true, data: { accepted: 0 } });
    }
    if (parsed.data.resume) {
      if (parsed.data.events.length) return res.status(400).json({ success: false, error: 'Preference updates cannot include events' });
      await resumeRankingCollection(getDbClient(), user.id);
      return res.json({ success: true, data: { accepted: 0 } });
    }
    if (!(await isFeatureEnabled('reviewPriority', { distinctId: user.id, email: user.email }))) {
      return res.status(403).json({ success: false, error: 'Ranking collection is disabled' });
    }
    const login = await githubService.getViewerLogin(req.params.id).catch(() => null);
    if (!login) return res.status(409).json({ success: false, error: 'GitHub identity is unavailable' });
    try {
      await storeRankingEvents(getDbClient(), req.params.id, user.id, login, parsed.data);
    } catch (error) {
      if (error instanceof Error && error.message === 'Invalid ranking identity or time') {
        return res.status(400).json({ success: false, error: error.message });
      }
      throw error;
    }
    res.json({ success: true, data: { accepted: parsed.data.enabled ? parsed.data.events.length : 0 } });
  });

  router.get('/:id/review-rank-model', async (req, res) => {
    const user = assertUser(req);
    const db = getDbClient();
    const [workspace] = await db
      .select({ id: workspacesTable.id })
      .from(workspacesTable)
      .where(and(eq(workspacesTable.id, req.params.id), eq(workspacesTable.ownerId, user.id)))
      .limit(1);
    if (!workspace) {
      return res.status(404).json({ success: false, error: 'Workspace not found' });
    }

    // Gated on the CALLER, matching `GET /features`: this decides what one
    // person's screen draws. The backfill and the trainer gate on the workspace
    // OWNER instead, because a sweep has no caller — and that is the gate that
    // bounds the GraphQL spend.
    if (!(await isFeatureEnabled('reviewPriority', { distinctId: user.id, email: user.email }))) {
      return res.json({ success: true, data: null });
    }

    const viewerLogin = await githubService.getViewerLogin(req.params.id).catch(() => null);
    if (!viewerLogin) return res.json({ success: true, data: null });

    const payload = await readReviewRankPayload(req.params.id, viewerLogin);
    res.json({ success: true, data: payload });
  });

  router.post('/', async (req, res) => {
    const user = assertUser(req);
    const db = getDbClient();
    const body = req.body as CreateWorkspaceRequest;
    const id = uuid();
    const now = new Date();

    // Auto-generate an identicon logo unless the client supplied one.
    let logo: WorkspaceLogo;
    try {
      logo = body.logo ? validateLogo(body.logo) : generatedLogo();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'invalid logo';
      return res.status(400).json({ success: false, error: msg });
    }

    await db.insert(workspacesTable).values({
      id,
      ownerId: user.id,
      name: body.name,
      description: body.description ?? null,
      logo,
      // Seeded rather than left to the resolver's fall-back. See
      // DEFAULT_MERGE_QUEUE_MODE: an ABSENT key means "has been draining in
      // order", which is not the same claim as "wants the current default".
      settings: { mergeQueueMode: DEFAULT_MERGE_QUEUE_MODE },
      createdAt: now,
      updatedAt: now,
    });

    const rows = await db
      .select()
      .from(workspacesTable)
      .where(eq(workspacesTable.id, id))
      .limit(1);
    // Fresh workspace has no repos or integrations yet — skip the load.
    res.status(201).json({
      success: true,
      data: rowToWorkspace(rows[0], { reposByWorkspace: new Map(), integrationsByWorkspace: new Map() }),
    } as ApiResponse<Workspace>);
  });

  router.patch('/:id', async (req, res) => {
    try {
      await requireWorkspaceAccess(req, req.params.id);
    } catch (err) {
      return handleAccessError(err, res);
    }
    const db = getDbClient();
    const body = req.body as UpdateWorkspaceRequest;
    const existing = await db
      .select({
        id: workspacesTable.id,
        ownerId: workspacesTable.ownerId,
        // Only the one flag, via ->>, so the probe never ships the settings
        // jsonb (prompts + prFilters live in there) just to read a boolean.
        autoKeepDefault: sql<
          string | null
        >`${workspacesTable.settings} ->> 'defaultAutoKeepMergeable'`,
        // Same ->> trick, one level deeper. Read here rather than from the
        // settings blob for the reason above: the probe must not ship prompts and
        // PR filters to answer a boolean.
        autoReview: sql<
          string | null
        >`${workspacesTable.settings} -> 'codeReview' ->> 'autoReview'`,
        // The two reviewer keys, which a patch of ONE of them is checked
        // against. Skill keys and names, a few hundred bytes.
        builtInReviewers: sql<
          string | null
        >`${workspacesTable.settings} -> 'codeReview' ->> 'builtInReviewers'`,
        customReviewers: sql<unknown>`${workspacesTable.settings} -> 'codeReview' -> 'customReviewers'`,
      })
      .from(workspacesTable)
      .where(eq(workspacesTable.id, req.params.id))
      .limit(1);
    if (!existing[0]) {
      return res.status(404).json({ success: false, error: 'Workspace not found' });
    }

    const updates: Record<string, unknown> = {};
    if (body.name !== undefined) updates.name = body.name;
    if (body.description !== undefined) updates.description = body.description;
    if (body.logo !== undefined) {
      try {
        updates.logo = validateLogo(body.logo);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'invalid logo';
        return res.status(400).json({ success: false, error: msg });
      }
    }
    if (body.settings !== undefined) {
      let prompts: PromptTemplateSettings | undefined;
      if (body.settings.prompts !== undefined) {
        try {
          prompts = promptSettingsPatch(body.settings.prompts);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'invalid prompts';
          return res.status(400).json({ success: false, error: msg });
        }
      }
      if (body.settings.sessionBranchPrefix !== undefined) {
        const prefix = normaliseBranchPrefix(body.settings.sessionBranchPrefix);
        if (!prefix.ok) return res.status(400).json({ success: false, error: prefix.error });
        body.settings.sessionBranchPrefix = prefix.value;
      }
      if (body.settings.sessionSkillPack !== undefined && typeof body.settings.sessionSkillPack !== 'boolean') {
        return res.status(400).json({ success: false, error: 'settings.sessionSkillPack must be true or false' });
      }
      if (body.settings.sessionMemory !== undefined && typeof body.settings.sessionMemory !== 'boolean') {
        return res.status(400).json({ success: false, error: 'settings.sessionMemory must be true or false' });
      }
      if (body.settings.claudeCoAuthoredBy !== undefined && typeof body.settings.claudeCoAuthoredBy !== 'boolean') {
        return res.status(400).json({ success: false, error: 'settings.claudeCoAuthoredBy must be true or false' });
      }
      if (body.settings.memoryReview !== undefined && !isMemoryReviewCadence(body.settings.memoryReview)) {
        return res.status(400).json({
          success: false,
          error: `settings.memoryReview must be one of: ${MEMORY_REVIEW_CADENCES.join(', ')}`,
        });
      }
      if (body.settings.autoResumeOnLimit !== undefined && typeof body.settings.autoResumeOnLimit !== 'boolean') {
        return res.status(400).json({ success: false, error: 'settings.autoResumeOnLimit must be true or false' });
      }
      if (body.settings.autoArchiveOnMerge !== undefined && typeof body.settings.autoArchiveOnMerge !== 'boolean') {
        return res.status(400).json({ success: false, error: 'settings.autoArchiveOnMerge must be true or false' });
      }
      if (body.settings.autoArchiveIdleDays !== undefined) {
        const idleDays = normaliseAutoArchiveIdleDays(body.settings.autoArchiveIdleDays);
        if (!idleDays.ok) return res.status(400).json({ success: false, error: idleDays.error });
        // Stored as a 0, never a JSON null: absent means the default, so "off" has to be a value.
        body.settings.autoArchiveIdleDays = idleDays.value ?? 0;
      }
      if (body.settings.fleetSwitchAtPercent !== undefined) {
        const switchAt = normaliseFleetSwitchAtPercent(body.settings.fleetSwitchAtPercent);
        if (!switchAt.ok) return res.status(400).json({ success: false, error: switchAt.error });
      }
      if (body.settings.fleetAgentOrder !== undefined) {
        const order = normaliseFleetAgentOrder(body.settings.fleetAgentOrder);
        if (!order.ok) return res.status(400).json({ success: false, error: order.error });
        body.settings.fleetAgentOrder = order.value;
      }
      if (
        body.settings.fleetUseFullQuotaWhenAllOver !== undefined &&
        typeof body.settings.fleetUseFullQuotaWhenAllOver !== 'boolean'
      ) {
        return res.status(400).json({
          success: false,
          error: 'settings.fleetUseFullQuotaWhenAllOver must be true or false',
        });
      }
      if (body.settings.visualReview !== undefined) {
        try {
          validateVisualReview(body.settings.visualReview);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'invalid visualReview';
          return res.status(400).json({ success: false, error: msg });
        }
      }
      // The whole list is sent on every edit and replaces what's stored (jsonb
      // `||` at the top level), so what lands is the NORMALISED array — trimmed
      // and de-duplicated — rather than whatever the client happened to hold.
      if (body.settings.prFilters !== undefined) {
        try {
          body.settings.prFilters = validatePRFilters(body.settings.prFilters);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'invalid prFilters';
          return res.status(400).json({ success: false, error: msg });
        }
      }
      // Turning the auto-keep default ON is an Unlimited feature. Gate the
      // TRANSITION, not the state: a workspace that already has it on predates
      // the gate and keeps it, so a free user is never made to pay to stay
      // where they are. Turning it off gives that up, and the next turn-on
      // needs the upgrade. Throws AutoKeepDefaultPlanError → 402 via the error
      // middleware, which is what opens the desktop UpgradeModal.
      if (
        body.settings.defaultAutoKeepMergeable === true &&
        existing[0].autoKeepDefault !== 'true'
      ) {
        await assertCanEnableAutoKeepDefault(existing[0].ownerId);
      }
      let codeReview: CodeReviewSettings | undefined;
      if (body.settings.codeReview !== undefined) {
        try {
          codeReview = codeReviewSettingsPatch(body.settings.codeReview);
          // Each reviewer must be a skill this workspace can run: a repository
          // it watches, or a skill saved to it. Checked on the list that was
          // SENT, so a reviewer saved earlier whose repository has since left
          // is named the next time the list is edited.
          if (codeReview.customReviewers) {
            codeReview.customReviewers = await checkCustomReviewers(
              req.params.id,
              codeReview.customReviewers
            );
          }
          // The two keys are judged TOGETHER, against what is stored, because a
          // client sends only the one it changed. Turning Talyn's reviewers off
          // is fine with a reviewer of your own and a dead setup without one.
          if (codeReview.customReviewers !== undefined || codeReview.builtInReviewers !== undefined) {
            const stored = resolveCodeReviewSettings({
              builtInReviewers: existing[0].builtInReviewers !== 'false',
              customReviewers: existing[0].customReviewers as CodeReviewSettings['customReviewers'],
            });
            const problem = codeReviewReviewersProblem({
              builtInReviewers: codeReview.builtInReviewers ?? stored.builtInReviewers,
              customReviewers: codeReview.customReviewers ?? stored.customReviewers,
            });
            if (problem) throw new CodeReviewRequestError(problem);
          }
        } catch (err) {
          if (err instanceof CodeReviewRequestError) {
            return res.status(400).json({ success: false, error: err.message });
          }
          throw err;
        }
        // Turning automatic review ON is an Unlimited feature. Gate the
        // TRANSITION, not the state — exactly as the auto-keep default above: a
        // workspace that already has it on predates the gate and keeps it, so a
        // free user is never made to pay to stay where they are. Turning it off
        // gives that up. Throws AutoReviewPlanError → 402, which is what opens the
        // upgrade modal with the FEATURE pitch rather than a usage count.
        if (codeReview.autoReview === true && existing[0].autoReview !== 'true') {
          await assertCanEnableAutoReview(existing[0].ownerId);
        }
      }
      updates.settings = mergedSettingsSql(body.settings, prompts, codeReview);
    }

    if (Object.keys(updates).length > 0) {
      updates.updatedAt = new Date();
      await db
        .update(workspacesTable)
        .set(updates)
        .where(eq(workspacesTable.id, req.params.id));
    }

    if (body.settings?.autoArchiveOnMerge === false) {
      await db.update(workbenchesTable).set({
        settings: sql`${workbenchesTable.settings} - 'archiveOnIdle'`,
      }).where(and(
        eq(workbenchesTable.workspaceId, req.params.id),
        isNull(workbenchesTable.archivedAt),
        sql`${workbenchesTable.settings} ->> 'archiveOnIdle' IS NOT NULL`,
      ));
    }

    const rows = await db
      .select()
      .from(workspacesTable)
      .where(eq(workspacesTable.id, req.params.id))
      .limit(1);
    const relations = await loadWorkspaceRelations(db, [rows[0].id]);
    res.json({
      success: true,
      data: rowToWorkspace(rows[0], relations),
    } as ApiResponse<Workspace>);
  });

  // ---- Settings → Sandbox setup: the dotfiles and the steps of every repository's image ----

  /** Workspace access, and the same sessions gate as the repository Setup list. */
  async function sandboxSetupGate(req: Request, res: Response): Promise<boolean> {
    try { await requireWorkspaceAccess(req, req.params.id); }
    catch (err) { handleAccessError(err, res); return false; }
    const user = assertUser(req);
    if (!(await userMayUseWorkbenches({ distinctId: user.id, email: user.email }))) {
      res.status(403).json({ success: false, error: 'Sessions are not available for this account.' });
      return false;
    }
    return true;
  }

  router.get('/:id/sandbox-setup', async (req, res) => {
    if (!(await sandboxSetupGate(req, res))) return;
    const setup = await getWorkspaceSandboxSetup(req.params.id);
    if (!setup) return res.status(404).json({ success: false, error: 'Workspace not found' });
    res.json({ success: true, data: setup });
  });

  router.put('/:id/sandbox-setup', async (req, res) => {
    if (!(await sandboxSetupGate(req, res))) return;
    try {
      const setup = await putWorkspaceSandboxSetup(req.params.id, req.body as PutWorkspaceSandboxSetupInput);
      if (!setup) return res.status(404).json({ success: false, error: 'Workspace not found' });
      res.json({ success: true, data: setup });
    } catch (err) {
      if (!(err instanceof SetupListError)) throw err;
      res.status(err.status).json({ success: false, error: err.message, code: err.code });
    }
  });

  router.post('/:id/sandbox-setup/steps/:stepId/retry', async (req, res) => {
    if (!(await sandboxSetupGate(req, res))) return;
    const step = await retrySetupStep({ workspaceId: req.params.id }, req.params.stepId);
    if (!step) return res.status(404).json({ success: false, error: 'This workspace has no such setup step.' });
    res.json({ success: true, data: step });
  });

  router.delete('/:id', async (req, res) => {
    const user = assertUser(req);
    const db = getDbClient();
    const result = await db
      .delete(workspacesTable)
      .where(and(eq(workspacesTable.id, req.params.id), eq(workspacesTable.ownerId, user.id)))
      .returning({ id: workspacesTable.id });
    if (result.length === 0) {
      return res.status(404).json({ success: false, error: 'Workspace not found' });
    }
    res.json({ success: true } as ApiResponse<void>);
  });

  return router;
}

interface WorkspaceRelations {
  reposByWorkspace: Map<string, Repository[]>;
  integrationsByWorkspace: Map<string, WorkspaceIntegrations>;
}

/**
 * Batch-load repos + integrations for a set of workspaces. One query per
 * table, grouped by workspaceId. Keeps `GET /workspaces` at O(1) queries
 * rather than N+1 as the list grows.
 */
async function loadWorkspaceRelations(
  db: Database,
  workspaceIds: string[]
): Promise<WorkspaceRelations> {
  if (workspaceIds.length === 0) {
    return { reposByWorkspace: new Map(), integrationsByWorkspace: new Map() };
  }

  const repoRows = await db
    .select({
      id: repositoriesTable.id,
      workspaceId: repositoriesTable.workspaceId,
      name: repositoriesTable.name,
      url: repositoriesTable.url,
      defaultBranch: repositoriesTable.defaultBranch,
    })
    .from(repositoriesTable)
    .where(inArray(repositoriesTable.workspaceId, workspaceIds));
  const reposByWorkspace = new Map<string, Repository[]>();
  for (const row of repoRows) {
    const arr = reposByWorkspace.get(row.workspaceId) ?? [];
    arr.push({
      id: row.id,
      name: row.name,
      url: row.url,
      defaultBranch: row.defaultBranch,
    });
    reposByWorkspace.set(row.workspaceId, arr);
  }

  const integrationRows = await db
    .select({
      workspaceId: integrationsTable.workspaceId,
      type: integrationsTable.type,
      enabled: integrationsTable.enabled,
    })
    .from(integrationsTable)
    .where(inArray(integrationsTable.workspaceId, workspaceIds));
  const integrationsByWorkspace = new Map<string, WorkspaceIntegrations>();
  for (const row of integrationRows) {
    const existing = integrationsByWorkspace.get(row.workspaceId) ?? {};
    // Expose presence + enabled flag only — never leak the token blob
    // out of the API. Frontend reads connection state via the dedicated
    // `/github` (etc.) endpoints when it needs more detail.
    if (row.type === 'github') {
      existing.github = { enabled: row.enabled, watchedRepos: [] };
    } else if (row.type === 'posthog') {
      existing.posthog = { enabled: row.enabled };
    }
    integrationsByWorkspace.set(row.workspaceId, existing);
  }

  return { reposByWorkspace, integrationsByWorkspace };
}

function rowToWorkspace(
  row: typeof workspacesTable.$inferSelect,
  relations: WorkspaceRelations
): Workspace {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? undefined,
    logo: (row.logo as WorkspaceLogo | null) ?? undefined,
    repos: relations.reposByWorkspace.get(row.id) ?? [],
    integrations: relations.integrationsByWorkspace.get(row.id) ?? {},
    settings: (row.settings as Workspace['settings']) ?? {},
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
