---
title: Quickstart
description: Sign in with GitHub, install the GitHub App, connect your Claude or ChatGPT subscription, and start your first session.
---

This page takes you from a new account to an agent working on your code. It takes about five minutes.

You need:

- A GitHub account.
- A Claude Pro or Max subscription, or a ChatGPT subscription for Codex.

## 1. Open Talyn

Use the web app at [app.talyn.dev](https://app.talyn.dev), or [install the desktop app](/docs/install) for macOS, Windows or Linux.

## 2. Sign in with GitHub

1. Select **Sign in with GitHub**.
2. Approve the sign-in in the browser window that opens.

Talyn returns you to the app. A short setup guide starts, with four steps.

## 3. Connect GitHub and install the GitHub App

The first step is **Connect GitHub**.

1. Select **Connect**.
2. In the browser, choose the account or organization to install the Talyn GitHub App on.
3. Choose all repositories, or only the repositories you want Talyn to use.
4. Return to Talyn. The row shows **Connected**.

The GitHub App is what gives Talyn live updates and lets an agent push to your branches. Without it, Talyn can only poll public repositories. To add another account or organization later, select **Install on another account**.

## 4. Choose your repositories

The next step asks where your agent will work.

1. Search for a repository.
2. Select at least one.
3. Select **Next**.

A repository marked **App not installed** belongs to an account that does not have the GitHub App yet. Install the App there first.

## 5. Connect your agent

Talyn runs the agent on your own Claude or ChatGPT subscription. Talyn's sandbox compute is free for your first 10 box-hours each month on the Free plan. Pick one:

- **Claude** uses your Claude Pro or Max subscription, or an Anthropic API key.
- **Codex** uses your ChatGPT subscription. Select **Sign in with ChatGPT**, then enter the code that Talyn shows on auth.openai.com. You do not need a terminal.

If you do not have a subscription, select **No subscription? Use an API key** and paste an Anthropic or OpenAI API key.

Follow the sign-in steps on the card. [Connect an agent](/docs/connect-agents) has the details for each one. You can connect both, and add the second one later.

You must connect Claude or Codex to start sessions in a sandbox. **Next** stays off until you do, and a line under it says what is missing. If OpenAI does not offer ChatGPT sign-in in your region, connect Claude instead.

### Use the CLI on your computer

This option is rolling out to some accounts. In the desktop app, select **Claude Code or Codex on this computer**. Talyn then uses the `claude` or `codex` CLI that you installed on your computer, so you do not sign in here. Talyn shows the CLIs that it found. It uses your default agent if you installed it. If not, it uses the other CLI. In step 6, select **Choose folder…** and pick your checkout of the repository, if Talyn does not know it yet. The session runs in a git worktree on your computer and uses no box-hours. [Local sessions](/docs/sessions#local-sessions) has the details. The web app cannot run sessions on your computer, so it shows a link to the desktop app.

If you do not have a subscription now, select **Skip for now**. Talyn skips the first session and opens your pull requests. Without an agent, you can still track your pull requests and the ones that wait for your review, read a pull request, review it on GitHub, merge it and use the merge queue. A banner at the top of the app stays until you connect an agent. Select **Connect an agent** in the banner to connect one.

The actions that need an agent stay in the app: starting a session, **Fix**, a code review and a schedule. When you select one with no agent connected, Talyn opens **Connect an agent** and tells you why. In the web and desktop apps, a **Fix** that you started runs at once after you connect an agent. For a session, select the send button again.

## 6. Start your first session

1. Pick a repository.
2. Under **What do you want your agent to do?**, describe a small task. For example: "Add a test for the date parser".
3. Select **Start session**.

For a sandbox session, the first start can take a little longer while Talyn prepares the sandbox image for the repository. After that, Talyn opens the session. You see the agent's work in the chat and its changes in the **Changes** tab.

When the change looks right, select **Create PR** in the session header. The agent writes the title and description, and Talyn commits, pushes and opens the pull request.

## Next

- [Sessions and threads](/docs/sessions) explains what you can do in a session.
- [Repository setup](/docs/repository-setup) shows how to install dependencies and start your dev server in the sandbox.
- [Pull requests](/docs/pull-requests) covers the PR dashboard and getting PRs merged.
