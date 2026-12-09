import { Router } from 'express';
import {
  bundledFleetModelCatalog,
  withAccountGatedModels,
  type ApiResponse,
  type FleetModelCatalog,
} from '@talyn/shared';
import { assertUser } from '../middleware/auth.js';
import { refreshFleetAccountModels } from '../services/selfHosted/accountModels.js';
import { listOwnerClaudeAccounts } from '../services/selfHosted/accounts.js';
import { isWithdrawnModel, replacementFor } from '../services/selfHosted/withdrawnModels.js';

/**
 * The agent models the apps may offer, with each agent's default.
 *
 * The apps read the model list from here, not from their own build. So a new
 * model, a new default or a retired id needs only a backend deploy. The desktop
 * and mobile apps show the change without a new release.
 *
 * A model that this process saw the vendor withdraw (`withdrawnModels.ts`) is
 * left out and mapped to its replacement, so that the pickers stop offering a
 * model that fails every run. An agent's default stays in the list: it is the
 * replacement for every other withdrawn model of that agent.
 *
 * An account-gated model (Mythos, see `ACCOUNT_GATED_FLEET_MODELS`) is added
 * only for a caller who owns a Claude account whose model list holds it.
 *
 * Mounted PRE-`ownerScope`, next to `/system`. The gated part reads only the
 * caller's own accounts, keyed by the user id that auth proved.
 */
export function fleetModelCatalog(): FleetModelCatalog {
  const catalog = bundledFleetModelCatalog();
  const defaults = new Set(Object.values(catalog.defaults));
  const withdrawn = catalog.models.filter((model) => isWithdrawnModel(model.id) && !defaults.has(model.id));
  if (withdrawn.length === 0) return catalog;
  const replacements = new Map(withdrawn.map((model) => [model.id, replacementFor(model.id)]));
  // An older retired id can point at a model that is now withdrawn too.
  const retired = Object.fromEntries(
    Object.entries(catalog.retired).map(([id, target]) => [id, replacements.get(target) ?? target]),
  );
  return {
    ...catalog,
    models: catalog.models.filter((model) => !replacements.has(model.id)),
    retired: { ...retired, ...Object.fromEntries(replacements) },
  };
}

/**
 * The model ids the user's Claude accounts can run. An account read for the
 * first time is waited for. A stale list is read again in the background, so
 * this call does not wait on Anthropic each time an app starts.
 */
async function ownerModelIds(userId: string): Promise<string[]> {
  const accounts = await listOwnerClaudeAccounts(userId);
  const lists = await Promise.all(accounts.map(async (account) => {
    if (!account.models) return (await refreshFleetAccountModels(account))?.ids ?? [];
    void refreshFleetAccountModels(account);
    return account.models.ids;
  }));
  return lists.flat();
}

/** The catalogue for this user: the shared one, plus the gated models their accounts can run. */
export async function fleetModelCatalogFor(userId: string): Promise<FleetModelCatalog> {
  const catalog = fleetModelCatalog();
  const ids = await ownerModelIds(userId).catch((err) => {
    console.warn('[models] reading account model lists failed:', err instanceof Error ? err.message : err);
    return [];
  });
  return withAccountGatedModels(catalog, ids);
}

export function modelRoutes(): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const user = assertUser(req);
    res.json({ success: true, data: await fleetModelCatalogFor(user.id) } as ApiResponse<FleetModelCatalog>);
  });

  return router;
}
