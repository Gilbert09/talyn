# Adding an agent or a model

Read this file before you add a coding agent to Talyn Fleet, or a model to an agent that exists.
The type `FleetAgent` (`packages/shared/src/index.ts`) names the agents: `claude`, `codex` and `antigravity`.
Antigravity was the third agent (PR #387, 2026-12-01). Some code still assumed two agents, and several bugs came from it.
This file records the rules and the checklist that come from that work.

## The rule: make the compiler find each place

Code that knows "the agents" must fail to compile when a new agent comes.
A new agent is then a list of type errors, not a list of bugs that users find.

- Use a `Record<FleetAgent, T>` for each value that changes by agent: labels, account kinds, defaults, credential fields.
  Examples: `AGENT_LABELS` in `packages/shared/src/cloudAgents.ts`, `FLEET_ACCOUNT_KINDS` in `packages/backend/src/services/selfHosted/accounts.ts`.
- Use a `switch` with an exhaustive `never` check when the code paths are different for each agent.
- Do not write a list of all agents in code, such as `['claude', 'codex']`. Make the list from the `Record` keys, or from one constant in `packages/shared`.
- Do not write a two-way test, such as `agent === 'codex' ? 'Codex' : 'Claude'`. For a third agent this gives the wrong answer and no error.
- Do not write user text that names "the other agent". With three agents there is no "other agent".
- When a feature is for only some agents, write one named constant with the agents that it supports, for example `const BOX_SHARING_AGENTS: readonly FleetAgent[] = ['claude', 'codex']`.
  Do not write the set of agents that it does not support. A new agent then gets no support until a person adds it.

**Example of the bug.** `addableBoxAgent` (`packages/shared/src/cloudAgents.ts`) looked for a missing `claude` or `codex` in the agents of a box.
An Antigravity box holds `['antigravity']`, so the function returned `claude`.
Web, desktop and mobile then showed "This sandbox runs only Codex. Restart it to add Claude." on each Antigravity session (fixed in PR #390).
No type error was possible, because the function used string literals and a two-way ternary.

## Where the decision lives: backend, shared or client

- A rule that decides what the product offers goes in `packages/shared`. Web, desktop and mobile then use the same function.
  The clients must not each have their own copy of the rule.
- The backend owns what a box holds (`settings.sandboxAgents`, written by `recordSandboxAgents`) and what a workspace has connected (`GET /cloud-providers`).
- A client can make a decision from these values with a shared function. This is correct when the input data is already on the client.
- A shared function change needs a client release. Web and the mobile update deploy on each push to `main`.
  The desktop app gets the change only from the next `Publish` run (every 6 hours, or start it by hand).
  When a fix must reach desktop users quickly, put the decision in the backend response, or start `Publish`.

## Checklist for a new agent

Each step names the main files. Search for the agent names to find the rest:

```sh
# Files that know Codex but not the new agent. Examine each one.
comm -23 \
  <(grep -rlE "'codex'|\"codex\"" --include=*.ts --include=*.tsx apps packages | grep -vE "__tests__|\.test\.|node_modules" | sort) \
  <(grep -rl "<new-agent>" --include=*.ts --include=*.tsx apps packages | sort)
```

1. **Type and flag.** Add the agent to `FleetAgent` in `packages/shared/src/index.ts`. Then fix each type error.
   Put the agent behind a PostHog flag in `FEATURE_FLAGS` (`packages/shared/src/featureFlags.ts`), like `antigravity`.
2. **Models.** Add the models and a default model (see the next section). Make `fleetProviderForModel` and `fleetAgentForModel` map the new provider to the agent.
3. **Credentials and sign-in.** Add the account kinds to `FLEET_ACCOUNT_KINDS` (`services/selfHosted/accounts.ts`), and add the store and the sign-in flow (`services/selfHosted/credentials.ts`, `routes/cloudProviders.ts`).
   Antigravity signs in on a temporary box through a PTY (`antigravityLogin.ts`). Test the sign-in on a real box. The first version failed in five different ways, and no unit test found them:
   - The box name was too long. The fleet limit is 40 characters.
   - The CLI showed a login menu and, later, a colour menu.
   - The PTY was too narrow, so the URL wrapped.
   - The login files were in `/home/fleet`, not in `/root`.
   - The file API refuses absolute paths.
   `hasCredentials` reads only stored state. It must not call the vendor.
4. **Account selection and failover.** `services/selfHosted/accountSelection.ts`, `exhaustedQuota.ts`, `cloudProviders/quotaFailover.ts`.
   Teach `packages/shared/src/agentOutage.ts` the vendor's outage text, and teach the rate-limit detection its quota text.
5. **Box, egress and runtime.** `services/workbenches/lifecycle.ts` (`recordSandboxAgents`), `sandboxRuntime.ts`, `boxCredentials.ts`, `services/selfHosted/sandboxRun.ts`.
   Decide if the agent can share a box with other agents. Antigravity cannot, so `switchChatAgent` (`sessionOps.ts`) moves the session to a new box.
   Decide if the warm pool can hold the agent (`warmPool.ts`). The egress routes and the pinned CLI version live in YAS, not in this repository.
   Find where the CLI saves a conversation. A move (`move.ts`, `moveExportScript`) and the agent memory backup (`agentBackups.ts`) must carry it.
   Without it, a resume after a restart or a lost box fails (Antigravity: `conversation "<id>" not found`, fixed 2026-12-02).
   An append-only file (Claude, Codex) uses the chunk backup. A file that changes in place (SQLite) needs a full snapshot, as Antigravity has.
6. **CLI runner and stream parser.** `packages/shared/src/agentStream.ts` builds the command line and parses the output. `services/workbenches/turns.ts` runs the turn.
   Send only flags that the CLI accepts. Check each flag on a real box.
7. **Product rules.** Decide where the agent is supported: sessions, threads, tasks, loops, automations, code review.
   Refuse the others at save time and at dispatch time (example: `ANTIGRAVITY_SESSIONS_ONLY` in `packages/shared/src/antigravity.ts`, used by `packages/shared/src/loops.ts`).
8. **Clients.** Make the change in web, desktop and mobile:
   - the connect screens and the account list (`FleetAccountsList.tsx`, `providerMeta.tsx`, `readiness.ts`);
   - the agent and model pickers (`ComposerControls.tsx`, `NewWorkbenchControls.tsx`, mobile `features/create/model.ts`);
   - the default-agent and default-model settings;
   - the labels, the slash commands and the notices.
9. **Usage and insights.** `services/insights/turnUsage.ts`, `turnUsageRows.ts`, `services/workbenches/limitResume.ts`.
10. **Public API, MCP and Slack.** The public schemas (`schemas/public/`), `services/public/projections.ts`, the MCP tools (`mcp/tools/sessions.ts`) and the Slack defaults (`services/slack/sessionDefaults.ts`).
    Then follow **Docs — keep them current** in `claude.md`.
11. **Search.** Run the `comm` command at the top of this section. Examine each file that it lists, and fix it or record why it is correct.
12. **Docs.** Record the vendor contract in `docs/CLOUD_PROVIDERS.md`, update `apps/marketing/content/docs/connect-agents.md`, and update this file.

## Checklist for a new model on an agent that exists

The model list is data. The backend serves it from `GET /models` (`packages/backend/src/routes/models.ts`), and web, desktop and mobile replace their bundled copy with that answer.
So a new model needs only a backend deploy. No desktop or mobile release is necessary.

1. Add the model to `BUNDLED_FLEET_MODELS` in `packages/shared/src/index.ts`, with `id`, `label`, `provider`, `tier` and `blurb`.
   - Put the most capable model first for each provider. `topFleetModelForModel` (code review depth) selects the first model of the provider, so the order is part of the contract.
   - Use a `tier` that the other agents also have. `fleetModelForAgentSwitch` keeps the tier when a chat moves to a different agent. With no match, the chat gets the default model of the new agent.
2. Make sure that `fleetProviderForModel` finds the correct provider for the id. An id that it does not know becomes `anthropic`, and the run then gets the wrong credential and the wrong egress routes.
3. Use the exact id that the CLI in the box accepts with the user's subscription. A subscription can refuse a model that the CLI knows. Example: OpenAI removed `gpt-5.1-codex` from ChatGPT sign-in, and each Codex run then failed.
4. To change a default, change `DEFAULT_FLEET_MODEL_ID`, `DEFAULT_FLEET_CODEX_MODEL_ID` or `DEFAULT_FLEET_ANTIGRAVITY_MODEL_ID`.
5. To remove a model, add it to `BUNDLED_RETIRED_FLEET_MODELS` with the model that replaces it. Workspaces that use the old id then move to the new one.
   `packages/backend/src/services/selfHosted/withdrawnModels.ts` does the same at run time when a vendor refuses a model.
6. List each model one time, without an effort in the id. When the model accepts only some efforts, set `efforts` on the catalogue entry.
   The composer then offers only those efforts, and a turn runs at the nearest one (`effortForFleetModel`).
   The CLI of Antigravity takes the effort as part of the model id (`gemini-4-hydrogen-medium`) and refuses `--effort`.
   `antigravityCliModel` (`packages/shared/src/agentStream.ts`) adds the effort to the id for `agy`.
7. A model that only some accounts can run (Mythos) goes in `ACCOUNT_GATED_FLEET_MODELS`, not in `BUNDLED_FLEET_MODELS`.
   The backend reads each Claude account's model list (`GET /v1/models` with the account's own credential, `services/selfHosted/accountModels.ts`) and keeps it in `fleet_accounts.models`.
   `GET /models` adds a gated model only for a user whose account lists it, after the first model of the vendor, so `topFleetModelForModel` does not change.
   `accountOverVerdict` gives reason `model` to an account that cannot run the run's model, and no fallback picks that account.
   Talyn cannot read an account's Cyber Verification Program tier (Defense Access). That tier changes the safeguards on a normal model id, so it is not a separate model.
8. `scripts/check-model-catalog.mjs` runs each day (`.github/workflows/model-catalog.yml`) and compares the Claude models with Anthropic's list. It does not check OpenAI or Google models.
9. Run the catalog tests: in `packages/backend`, `npx vitest run src/__tests__/fleetModelCatalog.test.ts src/__tests__/fleetModelChoice.test.ts src/__tests__/fleetProvider.test.ts src/__tests__/routes/models.test.ts src/__tests__/fleetAccountGatedModels.test.ts`.
   The web, desktop and mobile apps each have a `fleetModelCatalog` test too. Then start one session with the new model on a real box before you merge.

## Open gaps for Antigravity

On 2026-12-02 a search found these places that still know only Claude and Codex. Each is a bug for Antigravity users. Fix them, then remove them from this list.
Web and desktop have a copy of most client files.

- `packages/backend/src/services/public/projections.ts:222,300`: the public API reports each non-Codex session and chat as `claude`.
- `packages/backend/src/schemas/public/resources.ts:93`: the public agent enum is `['claude', 'codex']`.
- `packages/backend/src/schemas/public/sessionWork.ts:341,353`: readiness has no `antigravity` key, and `UpdateChatBody.agent` refuses `antigravity`.
- `packages/backend/src/services/slack/sessionDefaults.ts:39-40`: Slack ignores a last-used Antigravity and gives a workspace with only Antigravity a Claude default.
- `packages/backend/src/services/workbenches/threads.ts:294-295`: `continueAsThread` refuses `agent: 'antigravity'`.
- `packages/shared/src/workbenchPlan.ts:153-158`: Antigravity takes the Claude path, so `create_pr` sends its instructions two times.
- `Composer.tsx` (web and desktop): an Antigravity chat suggests Claude slash commands.
- `SessionsSettings.tsx` (web and desktop): the default-agent menu has no Antigravity, and the model row says "Claude".
- `sessionDefaults.ts` (web and desktop): a stored default of `antigravity` resets to Claude.
- `SpaceHomePage.tsx` (web and desktop): the fallback agent list is `['claude', 'codex']`.
- `apps/desktop/src/renderer/components/settings/sections/PullRequestsSettings.tsx:289`: an Antigravity fleet entry says "· Claude".
- `insights.ts` (web and desktop): the agent label is the raw `antigravity`.
- `apps/web/src/pages/HomePage.tsx:43-46` and the desktop copy: the welcome list has no Antigravity, and the hint says "Claude or ChatGPT subscription".
- `apps/mobile/src/features/settings/SessionSettings.tsx:16`: no Antigravity default-model row.
- Not confirmed: `packages/shared/src/agentOutage.ts` has no Antigravity outage text, and `packages/shared/src/transcript.ts:279,446` can add an open-tool note to Antigravity turns.
