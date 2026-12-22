import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, realpathSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexAgent } from './agents.mjs';

const token = process.env.TELEGRAM_BOT_TOKEN;
const root = realpathSync(process.env.AGENT_WORKSPACE || 'D:\\work');
const stateDir = fileURLToPath(new URL('./.state/', import.meta.url));
const providers = new Map([['codex', new CodexAgent()]]);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function api(method, payload = {}) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(method === 'getUpdates' ? 45_000 : 15_000)
    });
  } catch {
    throw new Error(`Telegram ${method} connection failed`);
  }
  const body = await response.json();
  if (!body.ok) {
    const error = new Error(`Telegram ${method} failed (HTTP ${response.status}, code ${body.error_code})`);
    error.telegramCode = body.error_code ?? response.status;
    throw error;
  }
  return body.result;
}

export function splitMessage(text, limit = 3900) {
  const parts = [];
  let remaining = String(text);
  while (remaining.length > limit) {
    let end = remaining.lastIndexOf('\n', limit);
    if (end < limit / 2) end = limit;
    // Avoid splitting a UTF-16 surrogate pair.
    if (/[\uD800-\uDBFF]/.test(remaining[end - 1])) end--;
    parts.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  if (remaining) parts.push(remaining);
  return parts;
}

export async function sendAgentReply(request, chat, markdown) {
  try {
    await request('sendRichMessage', {
      chat_id: chat,
      rich_message: { markdown }
    });
  } catch (error) {
    // Retry only definite API rejections. A network failure may have delivered the reply.
    if (![400, 404, 413].includes(error.telegramCode)) throw error;
    for (const part of splitMessage(markdown)) {
      await request('sendMessage', { chat_id: chat, text: part });
    }
  }
}

export function resolveProject(workspace, requested) {
  const target = realpathSync(path.resolve(workspace, requested));
  const relative = path.relative(workspace, target);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Project must be inside the workspace.');
  }
  if (!statSync(target).isDirectory()) throw new Error('Project must be a directory.');
  return target;
}

async function main() {
  if (!token) throw new Error('Start with start.ps1 or set TELEGRAM_BOT_TOKEN.');
  const bot = await api('getMe');
  mkdirSync(stateDir, { recursive: true });
  const statePath = path.join(stateDir, `${bot.id}.json`);
  const state = { owner: null, offset: undefined, project: '.', agent: 'codex', sessions: {} };
  try { Object.assign(state, JSON.parse(readFileSync(statePath, 'utf8'))); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  function save() {
    writeFileSync(statePath + '.tmp', JSON.stringify(state, null, 2));
    renameSync(statePath + '.tmp', statePath);
  }

  const pairingCode = randomBytes(6).toString('hex');
  console.log(`Bot @${bot.username} | Workspace ${root}`);
  if (!state.owner) console.log(`Open the bot in Telegram and send /pair ${pairingCode}`);
  else console.log('Ready. Send /help from your paired Telegram account.');

  let active = null;
  let closing = false;
  const send = async (chat, text) => {
    for (const part of splitMessage(text)) await api('sendMessage', { chat_id: chat, text: part });
  };
  const safeSend = (chat, text) => send(chat, text).catch(error => console.error(error.message));

  async function handle(message) {
    if (message?.chat?.type !== 'private' || !message.from || message.from.is_bot) return;
    const chat = message.chat.id;
    const text = message.text?.trim();
    if (!state.owner) {
      if (text === `/pair ${pairingCode}`) {
        state.owner = message.from.id;
        save();
        await send(chat, 'Paired successfully. Send /help for commands or send a task directly.');
      }
      return;
    }
    if (message.from.id !== state.owner) return;
    if (!text) return send(chat, 'Send a text message or command.');
    const [command, ...rest] = text.split(/\s+/);
    const argument = rest.join(' ');
    const sessionKey = () => JSON.stringify([state.agent, state.project]);
    if (command === '/start' || command === '/help') {
      return send(chat, 'Send any text to your coding agent.\n\n/projects — List workspace projects\n/project <path> — Select project (e.g. repo/data-masker)\n/agent — Show available agents\n/new — Start a fresh conversation in this project\n/status — Current task and project\n/stop — Stop the running task');
    }
    if (command === '/status') {
      return send(chat, `Agent: ${state.agent}\nProject: ${state.project}\nStatus: ${active ? 'Working' : 'Idle'}`);
    }
    if (command === '/stop') {
      if (!active) return send(chat, 'No task is running.');
      active.stop();
      return send(chat, 'Stopping the task...');
    }
    if (command === '/projects') {
      const names = [];
      for (const base of ['.', 'repo']) {
        try {
          const directory = resolveProject(root, base);
          for (const entry of await readdir(directory, { withFileTypes: true })) {
            if (entry.isDirectory() && !entry.name.startsWith('.')) {
              names.push(path.join(base, entry.name));
            }
          }
        } catch { /* Optional repo directory */ }
      }
      return send(chat, ['Available project paths:', '.', ...names].join('\n'));
    }
    if (active) return send(chat, 'A task is running. Use /status or /stop, or wait for its response.');
    if (command === '/project') {
      if (!argument) return send(chat, `Current project: ${state.project}`);
      try {
        state.project = path.relative(root, resolveProject(root, argument)) || '.';
        save();
        return send(chat, `Project selected: ${state.project}`);
      } catch { return send(chat, 'Choose an existing directory within the workspace.'); }
    }
    if (command === '/agent') {
      if (!argument) return send(chat, `Current: ${state.agent}\nAvailable: ${[...providers.keys()].join(', ')}`);
      if (!providers.has(argument)) return send(chat, 'Agent is not available.');
      state.agent = argument;
      save();
      return send(chat, `Agent selected: ${state.agent}`);
    }
    if (command === '/new') {
      delete state.sessions[sessionKey()];
      save();
      return send(chat, 'A fresh conversation will start with your next message.');
    }
    if (command.startsWith('/')) return send(chat, 'Unknown command. Send /help.');

    const cwd = resolveProject(root, state.project);
    const key = sessionKey();
    const provider = providers.get(state.agent);
    await send(chat, `Working with ${provider.name} in ${cwd}...`);
    active = provider.run({
      cwd,
      prompt: text,
      session: state.sessions[key],
      onSession: id => { state.sessions[key] = id; save(); }
    });
    const run = active;
    const heartbeat = setInterval(() => safeSend(chat, 'Still working. Use /status or /stop at any time.'), 90_000);
    run.done.then(
      reply => sendAgentReply(api, chat, reply).catch(error => console.error(error.message)),
      error => safeSend(chat, error.message)
    ).finally(() => {
      clearInterval(heartbeat);
      if (active === run) active = null;
    });
  }

  const shutdown = () => {
    closing = true;
    active?.stop();
    console.log('Stopping bridge...');
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  while (!closing) {
    try {
      const updates = await api('getUpdates', { offset: state.offset, timeout: 25, allowed_updates: ['message'] });
      for (const update of updates) {
        if (closing) break;
        // Checkpoint before dispatch to prevent re-running a coding task on restart.
        state.offset = update.update_id + 1;
        save();
        try { await handle(update.message); }
        catch (error) {
          console.error('Update failed:', error.message);
          if (state.owner && update.message?.from?.id === state.owner) {
            await safeSend(update.message.chat.id, 'Request failed. Check the laptop console.');
          }
        }
      }
    } catch (error) {
      console.error(error.message);
      if (!closing) await delay(3000);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
