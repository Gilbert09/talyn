---
title: Connect an agent
description: Run Claude Code on your Claude Pro or Max plan, or Codex on your ChatGPT plan. How to sign in, add more accounts and pick a default.
---

Talyn does not sell model usage. Each run uses the Claude or ChatGPT subscription that you connect, and the agent is the real Claude Code or Codex command-line tool.

You connect agents in **Settings > Agents** in the desktop app, or **Settings > Integrations** in the web app. The rows are **Claude subscription** and **Codex (ChatGPT) subscription**.

## Claude

You need a Claude Pro or Max subscription.

1. Select **Sign in with Claude**. Anthropic's own sign-in page opens in your browser. Talyn never sees your password.
2. Approve the request in the browser.
3. Copy the code that Anthropic shows you.
4. Paste it into **Code from Anthropic**. **Paste** reads it from your clipboard. You can also paste the address of the page that shows the code.
5. Select **Finish sign-in**.

The sign-in stays open for 30 minutes. If you close the dialog or reload the page, the code step comes back when you return. If you select **Sign in with Claude** again, Talyn gives you the same sign-in, so a code from the tab you already opened still works.

If you closed the Claude tab, or your browser blocked it, select **Open the sign-in page again**. If the code fails, select **Start over** to begin a new sign-in. **Cancel** stops the sign-in.

The row shows **Connected**.

If you do not have a Claude subscription, or you want to pay per token, open **No Claude subscription? Use an Anthropic API key** and paste an Anthropic Console API key. Usage on that key is billed by Anthropic per token.

## Codex

You need a ChatGPT subscription.

**In the web app and the mobile app:**

1. Select **Sign in with ChatGPT**. Talyn shows a code, such as `ABCD-EFGH`.
2. Select **Copy** (or **Copy code** on mobile), then select **Open ChatGPT**. OpenAI's own page opens at auth.openai.com. Talyn never sees your password.
3. Sign in to ChatGPT, then enter the code and approve the request.
4. Go back to Talyn. Talyn connects the account by itself. Keep the page open until the row shows **Connected**.

Only enter this code on auth.openai.com. Never give it to another person. The code expires after 15 minutes. If it expires, or you decline the request, select **Try again** to get a new code. If you close the dialog or reload the page, the same code comes back while it is still valid. **Cancel** stops the sign-in.

If ChatGPT says that device sign-in is off, turn on device code login in your ChatGPT security settings, then try again. In a ChatGPT workspace, an admin can control this setting for all members.

**In the desktop app:**

1. Select **Sign in with ChatGPT**. OpenAI's own sign-in page opens in your browser.
2. Sign in and approve the request.

If the browser sign-in does not finish, select **Having trouble? Sign in with a code instead**. This uses the same code steps as the web app.

**No ChatGPT subscription:** select **No ChatGPT subscription? Use an OpenAI API key** and paste an OpenAI platform key (`sk-…`). Usage on that key is billed by OpenAI per token.

**Advanced (web app only):** if you already use the Codex CLI, open **Advanced: paste auth.json from the Codex CLI**. Run `codex login` on your computer, then paste the contents of `~/.codex/auth.json` and select **Save sign-in**.

## More than one account

You can connect more than one account for each agent, for example a personal and a work Claude account. Talyn uses them in the order of the list. Use **Move up** and **Move down** to change the order.

Talyn gives a new account a name such as **Claude 2**. After the account connects, you can type a different name or keep that one. To change the name later, select it.

Each account row shows its usage. When one account reaches its limit, Talyn uses the next one. See [Usage limits and failover](/docs/troubleshooting#usage-limits-and-failover).

## Pick the agent and model

You pick the agent and model when you start a session. The agent picker shows **Claude Code** and **Codex**, and an agent you have not connected is greyed out with the reason. If you have not connected any agent, the new-session page says "Connect Claude or Codex to start a session." Select **Connect an agent** there to sign in. If a sign-in has expired, the button says **Reconnect**.

To set the defaults for new sessions, open **Settings > Sessions**. You can set the agent, the model, the reasoning effort, and whether new sessions start in plan mode.

### Models that only some accounts have

Anthropic gives the Claude Mythos models only to some organisations. Talyn reads the model list of each connected Claude account. If one of your accounts lists Mythos 5.2, Mythos 5.1 or Mythos 5, the Claude model menus show that model. If no account lists it, Talyn does not show it.

A session on a Mythos model uses only an account that has the model. When that account reaches its limit, Talyn does not move the session to a Claude account without Mythos. It uses the next agent instead, as for any other limit.

Talyn reads the list again every six hours. After you connect a new account, the menus show its models the next time the app gets focus.

For work that Talyn starts on a pull request, such as the **Fix** button, **Default for new tasks** sets which agent runs it. It is in **Settings > Pull requests** in the desktop app, and **Settings > Integrations** in the web app. Choose **Ask every time** to pick from a menu each time. You can also right-click **Fix** to pick a different agent for one run.

## Disconnect

Select the unlink icon on the row. Runs that need that agent stop being possible until you connect it again.

## When a sign-in stops working

If Anthropic or OpenAI rejects the saved sign-in, the row shows **Reconnect needed**. See [Reconnect an agent](/docs/troubleshooting#reconnect-needed).

Talyn shows a notice when an account needs to be signed in again. Failed turns that need sign-in show Reconnect beside Retry, which opens the agent settings.

## Google Antigravity

Google Antigravity is available behind the `antigravity` feature flag. It supports sessions only.
Tasks, schedules, automations, and code review require Claude or Codex.

In Settings, open **Google Antigravity** and select **Add Google Antigravity account**.
Select **Sign in with Google (subscription)**. Then select **Sign in to Google Antigravity**.
Talyn shows each stage and the elapsed seconds while the sandbox and CLI start.
When the link appears, open it and paste the Google code into Talyn.
Select **Finish sign-in**. Talyn shows **Saving your sign-in…** until the account is connected.
Select **Cancel** to stop the sign-in and remove its sandbox. Errors appear in the same flow. The same steps apply on web, desktop, and mobile.
You can select **Use a Gemini API key** instead. That option uses metered API access and needs live verification.
Connected accounts appear in the Google Antigravity list. You can rename, move, or remove each account.

The official CLI runs your own sign-in in your own boxes.
Talyn stores the CLI's login encrypted and never uses it itself.
Only the official CLI reads and refreshes the login. Talyn does not send subscription requests through a model proxy.
The saved login is restored only for the workspace and account that connected it.

Select **Refresh usage** on an Antigravity subscription account. On mobile, open the account menu to find this action.
Talyn shows the percentage used and the reset time for each limit that the CLI reports.
