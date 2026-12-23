import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, realpathSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexAgent } from './agents.mjs';
import { restartExitCode, superviseBridge } from './supervisor.mjs';

const token = process.env.TELEGRAM_BOT_TOKEN;
const root = realpathSync(process.env.AGENT_WORKSPACE || 'D:\\work');
const stateDir = fileURLToPath(new URL('./.state/', import.meta.url));
const providers = new Map([['codex', new CodexAgent()]]);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function api(method, payload = {}, signal) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([AbortSignal.timeout(method === 'getUpdates' ? 45_000 : 15_000), ...(signal ? [signal] : [])])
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

export function trackProgress(request, chat, messageId, context, onError = console.error) {
  const started = Date.now();
  let phase = 'Starting agent';
  let lastText = '';
  let pending = Promise.resolve();
  let busy = false;
  const entries = new Map();
  let dirty = true;
  let finished = false;
  const safe = (method, payload) => request(method, payload).catch(error => onError(error.message));
  const status = () => `${phase} (${Math.floor((Date.now() - started) / 1000)}s)`;
  const edit = async () => {
    const recent = [...entries.values()].map(entry => entry.text.length > 450 ? `${splitMessage(entry.text, 447)[0]}...` : entry.text);
    const text = splitMessage(`${context}\n${status()}${recent.length ? `\n\n${recent.join('\n\n')}` : ''}`)[0];
    if (text === lastText) return;
    await safe('editMessageText', { chat_id: chat, message_id: messageId, text });
    lastText = text;
  };
  let lastEdit = 0;
  let displayedPhase = '';
  const tick = () => {
    if (busy || finished) return;
    busy = true;
    const updates = [safe('sendChatAction', { chat_id: chat, action: 'typing' })];
    if (dirty || phase !== displayedPhase || Date.now() - lastEdit >= 12_000) {
      dirty = false;
      displayedPhase = phase;
      lastEdit = Date.now();
      updates.push(edit());
    }
    pending = Promise.all(updates).finally(() => { busy = false; });
  };
  tick();
  const timer = setInterval(tick, 4000);
  return {
    status,
    update(next, entry) {
      if (finished) return;
      phase = next;
      if (entry?.id && entry.text) {
        entries.set(entry.id, entry);
        if (entries.size > 7) entries.delete(entries.keys().next().value);
        dirty = true;
      }
    },
    async finish(next, finalReply) {
      finished = true;
      clearInterval(timer);
      await pending;
      // JSONL may report commentary and the final answer using the same item type.
      const last = [...entries.entries()].findLast(([, entry]) => entry.kind === 'message');
      if (last && last[1].text === finalReply) entries.delete(last[0]);
      phase = next;
      await edit();
    }
  };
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

export async function drainTaskQueue(queue, save, execute, canContinue, onError) {
  while (canContinue() && queue.length) {
    const task = queue.shift();
    try { save(); }
    catch (error) { queue.unshift(task); throw error; }
    try { await execute(task); }
    catch (error) { await onError(task, error); }
  }
}

export function bridgeCommand(text) {
  const value = text?.trim().toLowerCase();
  if (value === 'help') return '/help';
  if (/^restart (the )?(app|bridge)$/.test(value)) return '/restart';
  if (/^(check(ing)? |show |view )?(codex )?usage( limits)?$/.test(value)) return '/usage';
  if (/^(reset|new|start( a)? new|create( a)? new) (conversation|chat)$/.test(value)) return '/new';
  if (/^(enable |enter |switch to )?plan mode$/.test(value)) return '/plan';
  if (/^(enable |enter |switch to )?(default|execution|code) mode$/.test(value)) return '/execute';
  return value?.startsWith('/') ? value.split(/\s+/)[0] : null;
}

const commandGroups = [
  ['Projects and agents', [
    ['projects', '', 'List available projects'],
    ['project', ' <path>', 'Select a project (omit path to show current project)'],
    ['agent', ' <name>', 'Select an agent (omit name to list agents)']
  ]],
  ['Conversations and usage', [
    ['usage', '', 'Check usage limits and reset times'],
    ['new', '', 'Start a new conversation'],
    ['reset', '', 'Reset the current conversation']
  ]],
  ['Plan and execution', [
    ['plan', ' [task]', 'Enable Plan mode or plan a task immediately'],
    ['execute', ' [task]', 'Enable execution mode or execute a task immediately'],
    ['default', ' [task]', 'Alias for execution mode'],
    ['code', ' [task]', 'Alias for execution mode'],
    ['mode', '', 'Show the selected mode'],
    ['answer', ' <answer>', 'Answer a planning question (separate multiple answers with |)']
  ]],
  ['Task and bot controls', [
    ['status', '', 'Show task, conversation, mode, and queue count'],
    ['stop', '', 'Stop the current task'],
    ['restart', '', 'Reload the bridge after the current task'],
    ['start', '', 'Show this command reference'],
    ['help', '', 'Show all commands']
  ]]
];

export function telegramCommands() {
  return commandGroups.flatMap(([, commands]) => commands.map(([command, , description]) => ({ command, description })));
}

export function commandHelp() {
  return [
    'Telegram Agent Bridge — Help',
    'Send text to your agent. Additional tasks are queued automatically.',
    ...commandGroups.map(([heading, commands]) => `${heading}\n${commands.map(([command, args, description]) => `/${command}${args} — ${description}`).join('\n')}`),
    'Examples\n/project repo/data-masker\n/plan Add automatic detection\n/execute Implement the approved plan\n/answer 1 | Use SQLite',
    'Plain-text shortcuts: help, check usage, new conversation, reset conversation, plan mode, execution mode, restart app.',
    'First-time setup: /pair <code> (code displayed in the bridge console).'
  ].join('\n\n');
}

async function main() {
  if (!token) throw new Error('Start with start.ps1 or set TELEGRAM_BOT_TOKEN.');
  const bot = await api('getMe');
  mkdirSync(stateDir, { recursive: true });
  const statePath = path.join(stateDir, `${bot.id}.json`);
  const state = { owner: null, offset: undefined, project: '.', agent: 'codex', sessions: {}, queue: [], mode: 'default', managedSessions: {} };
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
  const registerCommands = chat => api('setMyCommands', { scope: { type: 'chat', chat_id: chat }, commands: telegramCommands() })
    .catch(error => console.error('Unable to update command menu:', error.message));
  if (state.owner) await registerCommands(state.owner);

  let active = null;
  let closing = false;
  let restartRequested = false;
  let draining = false;
  let polling;
  const close = () => { closing = true; polling?.abort(); };
  const send = async (chat, text) => {
    for (const part of splitMessage(text)) await api('sendMessage', { chat_id: chat, text: part });
  };
  const safeSend = (chat, text) => send(chat, text).catch(error => console.error(error.message));
  if (process.argv.includes('--restarted') && state.owner) {
    await safeSend(state.owner, 'Bridge restarted successfully. Ready for your next task.');
  }

  function drain() {
    if (draining || closing || restartRequested || !state.queue.length) return;
    draining = true;
    let completed = false;
    drainTaskQueue(state.queue, save, executeTask, () => !closing && !restartRequested,
      async (task, error) => {
        console.error('Task failed:', error.message);
        await safeSend(task.chat, `Task failed: ${error.message}`);
      }).then(() => { completed = true; }).catch(error => console.error('Queue failed:', error.message)).finally(() => {
        draining = false;
        if (restartRequested) close();
        else if (completed) drain();
      });
  }

  async function handle(update) {
    const message = update.message;
    const text = message?.text?.trim();
    const command = bridgeCommand(text);
    const authorized = message?.chat?.type === 'private' && message.from && !message.from.is_bot &&
      state.owner && message.from.id === state.owner;
    const newConversation = command === '/new' || command === '/reset';
    const isPrompt = text && !command;
    const modeCommand = command === '/plan' || command === '/execute' || command === '/default' || command === '/code';
    const modePrompt = modeCommand && text.startsWith('/') ? text.replace(/^\S+\s*/, '').trim() : '';
    // Persist queued prompts together with the Telegram checkpoint before acknowledging them.
    state.offset = update.update_id + 1;
    if (authorized && modeCommand) {
      state.mode = command === '/plan' ? 'plan' : 'default';
      if (!modePrompt) {
        save();
        await safeSend(message.chat.id, state.mode === 'plan' ? 'Plan mode enabled. Send a task to investigate and plan.' : 'Execution mode enabled. Send a task to implement changes.');
        return;
      }
    }
    if (authorized && (isPrompt || newConversation || modePrompt)) {
      const queued = draining || state.queue.length > 0 || restartRequested;
      const task = { chat: message.chat.id, project: state.project, agent: state.agent, mode: state.mode };
      if (newConversation) task.type = 'new';
      else task.prompt = modePrompt || text;
      state.queue.push(task);
      save();
      if (queued) await safeSend(message.chat.id, `${newConversation ? 'New conversation' : 'Task'} queued. Position: ${state.queue.length}.`);
      drain();
      return;
    }
    save();
    if (message?.chat?.type !== 'private' || !message.from || message.from.is_bot) return;
    const chat = message.chat.id;
    if (!state.owner) {
      if (text === `/pair ${pairingCode}`) {
        state.owner = message.from.id;
        save();
        await registerCommands(chat);
        await send(chat, 'Paired successfully. Send /help for commands or send a task directly.');
      }
      return;
    }
    if (message.from.id !== state.owner) return;
    if (!text) return send(chat, 'Send a text message or command.');
    const [, ...rest] = text.split(/\s+/);
    const argument = rest.join(' ');
    const sessionKey = () => JSON.stringify([state.agent, state.project]);
    if (command === '/start' || command === '/help') {
      return send(chat, commandHelp());
    }
    if (command === '/status') {
      return send(chat, `Agent: ${state.agent}\nProject: ${state.project}\nMode: ${state.mode}\nConversation: ${state.sessions[sessionKey()] || 'New conversation'}\nStatus: ${active ? active.progress.status() : draining ? 'Starting task' : 'Idle'}\nQueued tasks: ${state.queue.length}`);
    }
    if (command === '/mode') return send(chat, `Current mode: ${state.mode}. Use /plan or /execute to switch.`);
    if (command === '/answer') {
      const pending = active?.pendingQuestion;
      if (!pending) return send(chat, 'No question is waiting for an answer.');
      const parts = argument.split('|').map(part => part.trim());
      if (parts.length !== pending.questions.length || parts.some(part => !part)) return send(chat, `Provide ${pending.questions.length} answer(s), separated by |.`);
      const answers = Object.fromEntries(pending.questions.map((question, index) => {
        const choice = question.options?.[Number(parts[index]) - 1];
        return [question.id, { answers: [choice?.label || parts[index]] }];
      }));
      active.pendingQuestion = null;
      pending.answer(answers);
      active.progress.update('Thinking');
      return send(chat, 'Answer sent to Codex.');
    }
    if (command === '/usage') {
      const provider = providers.get(state.agent);
      if (!provider?.usage) return send(chat, 'Usage information is unavailable for this agent.');
      await safeSend(chat, 'Checking usage limits...');
      provider.usage(resolveProject(root, state.project)).then(report => safeSend(chat, report), error => safeSend(chat, error.message));
      return;
    }
    if (command === '/stop') {
      if (!active) return send(chat, 'No task is running.');
      active.progress.update('Stopping');
      active.stop();
      return send(chat, 'Stopping the task...');
    }
    if (command === '/restart' || /^restart (the )?(app|bridge)$/i.test(text)) {
      restartRequested = true;
      if (draining) return safeSend(chat, 'Restart queued. I will reload the bridge after the current task finishes.');
      await safeSend(chat, 'Restarting the bridge...');
      close();
      return;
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
    if (command?.startsWith('/')) return send(chat, 'Unknown command. Send /help.');
  }

  async function executeTask({ type, chat, prompt, project, agent, mode = 'default' }) {
    const key = JSON.stringify([agent, project]);
    if (type === 'new') {
      delete state.sessions[key];
      delete state.managedSessions[key];
      save();
      await safeSend(chat, `A fresh conversation for ${agent} in ${project} will start with your next message.`);
      return;
    }
    const cwd = resolveProject(root, project);
    const provider = providers.get(agent);
    if (!provider) throw new Error('Queued agent is no longer available.');
    const context = `${mode === 'plan' ? 'Planning' : 'Working'} with ${provider.name} in ${cwd}`;
    const statusMessage = await api('sendMessage', { chat_id: chat, text: `${context}\nStarting agent...` });
    const progress = trackProgress(api, chat, statusMessage.message_id, context);
    if (closing) {
      await progress.finish('Stopped');
      return;
    }
    try {
      active = provider.run({
        cwd,
        prompt,
        session: state.sessions[key],
        mode,
        useAppServer: state.managedSessions[key],
        onSession: id => { state.sessions[key] = id; if (mode === 'plan') state.managedSessions[key] = true; save(); },
        onQuestion: (questions, answer) => {
          active.pendingQuestion = { questions, answer };
          progress.update('Awaiting your answer');
          const details = questions.map(question => `${question.question}\n${(question.options || []).map((option, index) => `${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ''}`).join('\n')}`).join('\n\n');
          safeSend(chat, `${details}\n\nReply with /answer <answer>. For multiple questions, separate answers with |.`);
        },
        onProgress: (phase, entry) => { if (!active?.stopped) progress.update(phase, entry); }
      });
    } catch (error) {
      await progress.finish('Failed');
      throw error;
    }
    active.progress = progress;
    const run = active;
    await run.done.then(
      async reply => {
        await progress.finish(run.stopped ? 'Stopped' : 'Completed', reply);
        await sendAgentReply(api, chat, reply).catch(error => console.error(error.message));
      },
      async error => {
        await progress.finish(run.stopped ? 'Stopped' : 'Failed');
        await safeSend(chat, run.stopped ? 'Task stopped.' : error.message);
      }
    ).finally(() => {
      if (active === run) active = null;
    });
  }

  const shutdown = () => {
    restartRequested = false;
    close();
    active?.stop();
    console.log('Stopping bridge...');
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  drain();
  while (!closing) {
    try {
      polling = new AbortController();
      const updates = await api('getUpdates', { offset: state.offset, timeout: 25, allowed_updates: ['message'] }, polling.signal);
      for (const update of updates) {
        if (closing) break;
        try { await handle(update); }
        catch (error) {
          console.error('Update failed:', error.message);
          if (state.owner && update.message?.from?.id === state.owner) {
            await safeSend(update.message.chat.id, 'Request failed. Check the laptop console.');
          }
        }
      }
    } catch (error) {
      if (!closing) {
        console.error(error.message);
        await delay(3000);
      }
    }
  }
  if (restartRequested) process.exitCode = restartExitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const run = process.argv.includes('--worker') ? main() : superviseBridge(fileURLToPath(import.meta.url)).then(code => { process.exitCode = code; });
  run.catch(error => { console.error(error.message); process.exitCode = 1; });
}
