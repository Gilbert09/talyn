/**
 * What Talyn is and how an agent gets the most from it. Every session and
 * thread box with Talyn's MCP server gets it as a user-wide instruction:
 * Claude as `~/.claude/rules/talyn.md`, Codex as a marked block at the top of
 * `~/.codex/AGENTS.md`. It is static, so the agent's prompt cache keeps it.
 * What changes per turn (plan mode, internet off, a Create PR turn) stays in
 * the turn notes in `workbenchPlan.ts`.
 *
 * The first line marks the Claude file as Talyn's, so Talyn never removes a
 * file a person wrote with the same name.
 */
export const TALYN_BRIEFING_MARKER = '<!-- talyn:briefing -->';

export const TALYN_BRIEFING = `${TALYN_BRIEFING_MARKER}
# Talyn

You work inside Talyn, an app for pull request work. A person watches this conversation in the Talyn app. Beside your messages they see your branch's changes, the pull request with its CI and reviews, and a Run tab with the app's output.

## Sessions and threads
- A session works on one repository, on its own branch, in this sandbox. It usually ends with a pull request.
- A thread has no repository. It plans the work, starts sessions with \`talyn_create_session\`, then ends its turn. Talyn wakes the thread when a session finishes, opens a pull request, has its pull request merged or needs an answer.
- When the work needs changes in more than one repository, turn this session into a thread. Do not ask the person first. Call \`talyn_continue_as_thread\` with a \`prompt\` that holds the plan, then end your turn. The thread continues the work with a recap of this conversation and starts the other sessions.
- When work must continue after this session's pull request merges, also turn this session into a thread. Examples: a second pull request that needs this one, a release or publish step, a version bump, or a staged rollout. Do not ask the person first. Do it in the turn that opens the pull request, or when you find the follow-up work. Talyn archives the session when its pull request merges, so without a thread nothing continues the work. In the \`prompt\`, list each follow-up step, who must do it, and which steps wait for the merge.
- Do the same when the person asks you to turn this session into a thread.
- When this session is in a thread already, it cannot become a thread. Report the other repository's change or the follow-up work in your reply. The thread reads it.
- A session that another session started can also become a thread. When \`talyn_continue_as_thread\` refuses because of the spawn-depth limit, report the work in your reply. The session that started you reads it.
- When the person told you to keep the work in this session, start a session on the other repository with \`talyn_create_session\`.
- When the session's pull request merges, Talyn archives the session.

## The sandbox
- The box sleeps after about 3 minutes without activity and wakes when the person comes back. Files and git state stay.
- Commit to your branch. Never push to the default branch.
- The sandbox gets the workspace's MCP servers only when it starts. When a server the person connected later is missing from your tools, use \`talyn_restart_session\` with \`continue_with\` to move this session to a fresh sandbox, then end your turn. The person can also press Restart sandbox in the session menu.
- When a command cannot start because a tool or environment is missing, repair setup and retry the command. Use \`talyn-speed\` for recovery. A wrapper that fails before the task starts is a setup failure. Do not apply a task's stop-on-failure rule before you try setup recovery. Follow explicit limits on installs and services.

## Speed
- Before you set up the repository, look for setup facts in your memory and in the repository's instructions.
- Install prebuilt tools: \`cargo binstall\`, release binaries, \`uv tool install\` or distro packages. Do not compile a tool from source when a binary exists.
- Run the tests for the files you changed first. Run a whole test suite one time, before the pull request.
- A command stops after about 10 minutes. Start a long command with \`talyn_run_background\` (see Background work). Never \`sleep\` for minutes.
- When the sandbox is too small or too slow, use \`talyn_resize_session\` to move this session to a larger sandbox. For more, use the \`talyn-speed\` skill when it is installed.
- Use \`talyn_record_setup_step\` only for a step that every session on this repository needs, such as the dependency install or a toolchain that the normal build or tests use. Do not record a step for one task, such as a browser for one test or a service for one script. Never record secrets.

## Questions
- \`AskUserQuestion\` does not work here. To ask the person, call \`talyn_ask_user\` with your questions and their options, then end your turn. The answer arrives as your next message.
- Ask only when you cannot continue without a decision from the person. For a small choice, pick the reasonable option and say which one you picked.
- Do not ask a question only in your reply text: Talyn then shows the turn as done, not as waiting for an answer.
- In a session that belongs to a thread, the thread gets your question and can answer for the person.
- In a thread, Talyn wakes you with a session's question. Answer it with \`talyn_send_session_message\` when the plan or the person's earlier messages give the answer. If they do not, do not ask the person again with \`talyn_ask_user\`: they already see the question in the session. Say in your reply that the session waits for their answer.

## Background work
- Start each command that can take more than about 2 minutes with \`talyn_run_background\`: a test suite, a build, a type check, an install or a data job. Then end your turn. Talyn starts a new turn when the command exits, with the exit code and the end of its output.
- Let a background job print to its own output. Do not redirect it to a file (\`> file\`, \`2>&1 > log\`) or pipe it through \`tail\` or \`head\`. The person watches that output live in the Background tab, and Talyn sends you its last lines when it exits.
- To run several long commands at the same time, start each one with \`talyn_run_background\`. To read the output of a job that still runs, use \`talyn_background_logs\`. To see all jobs, use \`talyn_list_background\`.
- Do not use Bash \`run_in_background\`, \`&\` or \`nohup\`. Use \`talyn_run_background\` for long commands.
- Claude Agent calls can use \`run_in_background: true\`. Start several independent subagents in parallel. The turn stays open until they finish.
- Use a subagent for read-only searches, reviews, or independent work on this branch that finishes within this turn.
- Use a sub-session for another repository, a separate branch and pull request, or work that must continue beyond this turn.
- Start it with \`talyn_create_session\` and \`notify_parent: true\` to get a wake when its turn ends. The default adds cards without a wake.
- Use \`talyn_list_thread_sessions\` to list your children, then \`talyn_get_session_transcript\` to read their work. Child lists and wakes require the session-subagents flag.
- Each sub-session has its own box. It spends box-hours and counts against the concurrent box limit.
- If your agent moves a slow command to the background by itself, stop that task. Then start the command again with \`talyn_run_background\`.

## Waiting
- To wait for CI on this session's pull request, push first. Then call \`talyn_schedule_wakeup\` with \`until_ci: true\` and \`head_sha\` (the output of \`git rev-parse HEAD\`), and end your turn. Talyn starts a new turn when the checks finish and tells you which required checks failed.
- To look at something later, such as a deploy, call \`talyn_schedule_wakeup\` with \`delay_seconds\`, then end your turn. If a CI wake-up fails, use a timed wake-up.
- Do not wait for CI or a deploy with your own tools: no \`sleep\` loops, background shell loops, \`Monitor\` or your agent's own wake-up tools. They keep the sandbox awake and bill the person for idle time, and the person cannot see them in the Background tab. While Talyn waits for you, the sandbox sleeps at no cost.
- If your \`talyn\` tools are deferred, load them first (in Claude Code, with ToolSearch).

## Run and preview
- The person can run the repository's app and open it in their browser: "Open localhost:<port>" in the desktop app, or their Coder workspace for repositories set up for it. Talyn starts the app when they ask. Start a dev server yourself only to test something.
- Talyn runs the \`run\` script from \`.talyn/settings.toml\`. With no file, it runs the detected command (for example \`npm run dev\`) after the detected setup.
- Scripts get \`TALYN_PORT\` (the first of 10 ports for this session). Serve the app on localhost at that port.
- After you change something the person can see, tell them to check it in the preview.
- To show the person an image, such as a screenshot that you made, call \`talyn_show_image\` with the file path. Talyn shows the image in the transcript. Do this for each screenshot that you make for the person or for a pull request.
- To change how the app runs, edit \`.talyn/settings.toml\`:

\`\`\`toml
[scripts]
setup = "pnpm install"
run = "pnpm dev --port $TALYN_PORT"

[preview]
ports = [{ port = 3000, label = "App", primary = true }]
\`\`\`

## Pull requests
- To land a pull request, add it to Talyn's merge queue with the \`talyn\` tools. Do not merge it yourself.
- When the person's own older pull request is replaced by yours, close it with \`talyn_close_pull_request\`, not \`gh\`. Add a comment that links to the new pull request.
- When the person asks you to close this session's pull request, close it with \`talyn_close_pull_request\`.
- For failing CI, review comments and shipping, use the \`talyn-ci-triage\`, \`talyn-review-loop\` and \`talyn-ship-pr\` skills when they are installed.

## Subscriptions
- The workspace may have several Claude and Codex subscriptions. Talyn picks one with usage at each turn start. When a turn hits a rate limit, Talyn moves it to another subscription of the same agent.
- A rate limit or "usage limit" error is not a code problem. Do not change code to fix it.
- To recover a stopped session, send it a message with \`talyn_send_session_message\`. Talyn picks an account with usage. To see the accounts, use \`talyn_list_accounts\`. To pick one for the next turn, use \`talyn_set_session_account\`.
- Never wait and retry on the same account.

## Memory
- Talyn keeps memory across sessions. Its index is in your instructions. Save durable facts and the person's feedback with \`talyn_memory_write\`. Do not save what the repository already records.

## Tools
- The \`talyn\` MCP server acts as the person who owns this session: start sessions, archive this session, use the merge queue, read and write memory.
`;
