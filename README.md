# Telegram Agent Bridge

Control a local coding agent from a private Telegram chat while the Windows laptop is running. The bot uses Telegram long polling over HTTPS. No inbound port or public server is required.

## First-time setup

1. Open Telegram and start a chat with the official @BotFather. Send /newbot and follow its instructions. Keep the bot token private.
2. Sign in to the local Codex CLI from PowerShell if needed.

   ```powershell
   & "$env:LOCALAPPDATA\Programs\OpenAI\Codex\bin\codex.exe" login
   & "$env:LOCALAPPDATA\Programs\OpenAI\Codex\bin\codex.exe" login status
   ```

3. Start the bridge from PowerShell.

   ```powershell
   cd D:\work\repo\telegram-agent-bridge
   powershell -ExecutionPolicy Bypass -File .\start.ps1
   ```

4. Paste the bot token at the masked prompt. The terminal will display the bot username and a randomly generated /pair command. Open your bot on the phone and send that exact pairing command.
5. Send `/help` or `help` to see the complete command reference, or open Telegram's command menu by typing `/`. Select a project or send a task directly.

## Example conversation

```text
/projects
/project repo/data-masker
Find the cause of the clipboard masking bug, fix it, and run the relevant tests.
What files did you change?
/status
/new
```

## Commands

| Command | Description |
| --- | --- |
| /projects | List directories under the workspace and its repo folder |
| /project <path> | Select a project within D:\work; use /project . for the whole workspace |
| /agent | Show the current agent and available providers |
| /usage | Read Codex account usage limits and reset times using the existing login |
| /new or /reset | Start a new conversation for the selected agent and project |
| /plan | Enable native Codex Plan mode (or `/plan <task>` to plan immediately) |
| /execute, /default, /code | Return to execution mode (or include a task) |
| /mode | Show the selected mode |
| /answer | Answer a blocking planning question using text or option numbers |
| /status | Show the active project, provider, task status, and queued task count |
| /stop | Attempt to stop the current agent process and its children |
| /restart | Automatically reload the bridge after the current task finishes |
| /help, /start | Display all commands with examples |

Each agent and project has its own conversation ID, saved locally so follow-up messages can resume across restarts. Send additional prompts while a task runs to queue them in arrival order. The bot acknowledges each queued prompt with its position, stores it locally across restarts, and automatically starts the next task after the previous response. Each queued prompt uses the project and agent selected when it was received. `/new` and `/reset` are also ordered in the queue, so prompts sent after them use a fresh conversation. You can also send `check usage`, `new conversation`, or `reset conversation` as plain text. `/stop` stops the current task and processing continues with the queue. The bot shows a typing indicator and updates a single status message every few seconds with elapsed time and recent Codex activity, including commentary, commands and exit codes, file changes, tool calls, searches and plan updates. The final response is sent separately. Stopping a task may leave changes that have already been applied.

Agent responses use Telegram's native rich messages to display Markdown headings, bold and italic text, lists, code blocks, clickable links, and tables. If Telegram rejects a rich message, the bridge delivers the original response as plain text in smaller messages. Use a current Telegram app for rich-message rendering.

Plan mode uses the Codex app-server's native collaboration mode with a read-only sandbox. Send `/plan` or `plan mode`, then your task. When Codex asks a question, reply with `/answer` followed by the answer or option number. Separate multiple answers with `|`. Send `/execute` to return to execution mode and continue the same conversation. Each queued prompt retains the mode selected when received.

## Running and configuration

Keep the terminal and laptop running with an internet connection. The phone can use any internet connection. Press Ctrl+C to stop the bridge. If the laptop sleeps, polling and agent work pause or stop depending on Windows behavior.

The launcher prompts for the token each time it is started from PowerShell. Send `/restart` or `restart app` in Telegram to reload the bridge automatically with the existing token, pairing, and conversation sessions. The bot reports when it is ready again. You can also supply TELEGRAM_BOT_TOKEN through your own environment or secret manager. The bot does not save the token or pass it into Codex's environment. Pairing and conversation IDs are stored in the ignored .state folder. To change the paired account, stop the bot and remove its specific numeric bot-ID JSON state file, then restart and pair again.

Optional environment variables:

- CODEX_EXE — absolute path to a Codex executable. Defaults to the installed OpenAI Codex app binary or codex on PATH.
- AGENT_WORKSPACE — override the workspace root (default D:\work).

The bridge runs Codex with `danger-full-access` and approval policy `never`. Tasks have the filesystem and network access of the Windows account running the bridge and can execute without interactive approval. Existing Codex authentication and configuration are used. The bridge uses the installed CLI's explicit session IDs and passes message text through stdin.

The bridge is deliberately designed for private, single-user operation. Only the paired account can run tasks. Keep control of that Telegram account and the bot token. Messages and responses go through Telegram and may contain workspace information; use the bot for material suitable for that channel.

## Adding providers

The provider interface is in agents.mjs. Add a provider with a name and run({ cwd, prompt, session, onSession, onProgress }) method returning { done, stop, stopped }. The done promise resolves to the answer, stop cancels the running task, and stopped indicates cancellation. Call onProgress with a short activity description and an optional entry containing id, text and kind. Reuse the entry ID to update an activity as it completes. Register the provider in the providers map in bridge.mjs. Claude Code can be integrated through that interface when its CLI is installed and configured.

## Verification

```powershell
npm test
```

API references: https://core.telegram.org/bots/api and https://developers.openai.com/blog/codex-as-a-platform.
