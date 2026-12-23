import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { splitMessage, resolveProject, sendAgentReply, trackProgress, drainTaskQueue, bridgeCommand, commandHelp, telegramCommands } from './bridge.mjs';
import { describeActivity } from './agents.mjs';
import { restartExitCode, superviseBridge } from './supervisor.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { readCodexUsage, formatUsage } from './usage.mjs';
import { runModeTurn } from './plan.mjs';

test('conversation management and usage shortcuts are recognized without intercepting general prompts', () => {
  assert.equal(bridgeCommand('help'), '/help');
  assert.equal(bridgeCommand('check Codex usage'), '/usage');
  assert.equal(bridgeCommand('create a new conversation'), '/new');
  assert.equal(bridgeCommand('reset chat'), '/new');
  assert.equal(bridgeCommand('/reset'), '/reset');
  assert.equal(bridgeCommand('plan mode'), '/plan');
  assert.equal(bridgeCommand('execution mode'), '/execute');
  assert.equal(bridgeCommand('Check usage of memory in this process'), null);
});

test('help and Telegram menu expose all supported commands with valid descriptions', () => {
  const expected = ['projects', 'project', 'agent', 'usage', 'new', 'reset', 'plan', 'execute', 'default', 'code', 'mode', 'answer', 'status', 'stop', 'restart', 'start', 'help'];
  const commands = telegramCommands();
  assert.deepEqual(commands.map(entry => entry.command), expected);
  for (const entry of commands) {
    assert.match(entry.command, /^[a-z0-9_]{1,32}$/);
    assert.ok(entry.description.length > 0 && entry.description.length <= 256);
    assert.ok(commandHelp().includes(`/${entry.command}`));
  }
  assert.ok(commandHelp().includes('/pair <code>'));
  assert.ok(commandHelp().length < 3900);
});

test('native plan mode uses read-only permissions and sends a planning answer to Codex', async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const messages = [];
  const emit = event => child.stdout.write(JSON.stringify(event) + '\n');
  child.stdin.on('data', data => {
    const message = JSON.parse(data.toString());
    messages.push(message);
    if (message.method === 'initialize') emit({ id: message.id, result: {} });
    if (message.method === 'thread/resume') emit({ id: message.id, result: { thread: { id: 'thread' }, model: 'test-model' } });
    if (message.method === 'turn/start') {
      emit({ id: message.id, result: { turn: { id: 'turn' } } });
      emit({ id: 99, method: 'item/tool/requestUserInput', params: { isBlocking: true, questions: [{ id: 'q', question: 'Which option?' }] } });
    }
    if (message.id === 99) {
      emit({ method: 'item/completed', params: { threadId: 'thread', item: { id: 'plan', type: 'plan', text: 'Plan ready' } } });
      emit({ method: 'turn/completed', params: { threadId: 'thread', turn: { status: 'completed' } } });
    }
  });
  const run = runModeTurn('codex', { cwd: '.', prompt: 'Plan the task', session: 'thread', mode: 'plan',
    onSession: () => {}, onProgress: () => {}, describeActivity,
    onQuestion: (questions, answer) => answer({ [questions[0].id]: { answers: ['First'] } }) }, () => child);
  assert.equal(await run.done, 'Plan ready');
  assert.equal(messages.find(message => message.method === 'thread/resume').params.sandbox, 'read-only');
  assert.equal(messages.find(message => message.method === 'turn/start').params.collaborationMode.mode, 'plan');
  assert.deepEqual(messages.find(message => message.id === 99).result.answers.q.answers, ['First']);
});

test('usage reads native Codex account limits and formats the returned windows', async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const messages = [];
  child.stdin.on('data', data => {
    const message = JSON.parse(data.toString());
    messages.push(message.method);
    if (message.id === 1) child.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\n');
    if (message.id === 2) child.stdout.write(JSON.stringify({ id: 2, result: {
      rateLimits: { limitName: 'Codex', primary: { usedPercent: 20, windowDurationMins: 300 }, secondary: { usedPercent: 55, windowDurationMins: 10080 } }
    } }) + '\n');
  });
  const result = await readCodexUsage('codex', '.', () => child);
  assert.deepEqual(messages, ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.match(formatUsage(result), /5h: 80% remaining/);
  assert.match(formatUsage(result), /7d: 45% remaining/);
});

test('queued prompts run sequentially, including prompts received during a task', async () => {
  const queue = ['first', 'second'];
  const events = [];
  await drainTaskQueue(queue, () => events.push(`save:${queue.join(',')}`), async task => {
    events.push(`start:${task}`);
    if (task === 'first') queue.push('third');
    await Promise.resolve();
    events.push(`end:${task}`);
  }, () => true, () => assert.fail('Unexpected failure'));
  assert.deepEqual(events, ['save:second', 'start:first', 'end:first', 'save:third', 'start:second', 'end:second', 'save:', 'start:third', 'end:third']);
});

test('failed queued tasks do not block later prompts and restart leaves pending tasks intact', async () => {
  const queue = ['bad', 'next', 'pending'];
  const events = [];
  let restart = false;
  await drainTaskQueue(queue, () => {}, async task => {
    if (task === 'bad') throw new Error('failed');
    events.push(task);
    restart = true;
  }, () => !restart, async task => events.push(`failed:${task}`));
  assert.deepEqual(events, ['failed:bad', 'next']);
  assert.deepEqual(queue, ['pending']);
});

test('supervisor relaunches the worker on restart and stops on normal exit', async () => {
  const launches = [];
  const exit = await superviseBridge('bridge.mjs', (exe, args, options) => {
    launches.push({ exe, args, options });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', launches.length === 1 ? restartExitCode : 0));
    return child;
  });
  assert.equal(exit, 0);
  assert.deepEqual(launches.map(launch => launch.args), [
    ['bridge.mjs', '--worker'],
    ['bridge.mjs', '--worker', '--restarted']
  ]);
  assert.equal(launches[0].options.env, launches[1].options.env);
});

test('supervisor does not retry a failed worker', async () => {
  let launches = 0;
  const exit = await superviseBridge('bridge.mjs', () => {
    launches++;
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', 1));
    return child;
  });
  assert.equal(exit, 1);
  assert.equal(launches, 1);
});

test('task feedback sends typing activity and edits one message through completion', async () => {
  const calls = [];
  const progress = trackProgress(async (method, payload) => calls.push({ method, payload }), 123, 456, 'Working');
  progress.update('Running a command');
  assert.match(progress.status(), /^Running a command \(\d+s\)$/);
  await progress.finish('Completed');
  assert.equal(calls[0].method, 'sendChatAction');
  assert.ok(calls.slice(1).every(call => call.method === 'editMessageText' && call.payload.message_id === 456));
  assert.match(calls.at(-1).payload.text, /Completed \(\d+s\)/);
});

test('Codex events expose commentary, command results, file changes and plan progress', () => {
  const activity = (type, item) => describeActivity({ type, item: { id: 'item-1', ...item } });
  assert.equal(activity('item.completed', { type: 'agent_message', text: 'Checking the tests.' }).entry.text, 'Checking the tests.');
  assert.equal(activity('item.started', { type: 'command_execution', command: 'npm test' }).entry.text, 'Running: npm test');
  assert.equal(activity('item.completed', { type: 'command_execution', command: 'npm test', exit_code: 1 }).entry.text, 'exit 1: npm test');
  assert.match(activity('item.completed', { type: 'file_change', changes: [{ kind: 'update', path: 'app.js' }] }).entry.text, /update app.js/);
  assert.match(activity('item.updated', { type: 'todo_list', items: [{ text: 'Run tests', completed: true }] }).entry.text, /\[x\] Run tests/);
  assert.deepEqual(activity('item.completed', { type: 'reasoning', text: 'private reasoning' }), { phase: 'Thinking' });
});

test('progress retains recent activity, replaces running entries and omits the final reply', async () => {
  const calls = [];
  const progress = trackProgress(async (method, payload) => calls.push({ method, payload }), 123, 456, 'Working');
  progress.update('Thinking', { id: 'comment', text: 'Checking the tests.', kind: 'message' });
  progress.update('Running a command', { id: 'cmd', text: 'Running: npm test' });
  progress.update('Thinking', { id: 'cmd', text: 'exit 0: npm test' });
  progress.update('Preparing a response', { id: 'final', text: 'Everything passed.', kind: 'message' });
  await progress.finish('Completed', 'Everything passed.');
  const text = calls.at(-1).payload.text;
  assert.match(text, /Checking the tests/);
  assert.match(text, /exit 0: npm test/);
  assert.doesNotMatch(text, /Running: npm test|Everything passed/);
});

test('long messages split without losing content or splitting emoji', () => {
  const original = 'a'.repeat(3899) + '😀' + '\n' + 'b'.repeat(5000);
  const chunks = splitMessage(original);
  assert.equal(chunks.join(''), original);
  assert.ok(chunks.every(chunk => chunk.length <= 3900));
  assert.ok(chunks.every(chunk => !/[\uD800-\uDBFF]$/.test(chunk)));
});

test('project selection stays within the workspace', () => {
  const parent = mkdtempSync(fileURLToPath(new URL('./agent-bridge-test-', import.meta.url)));
  try {
    const workspace = path.join(parent, 'workspace');
    const project = path.join(workspace, 'project');
    const outside = path.join(parent, 'outside');
    mkdirSync(project, { recursive: true });
    mkdirSync(outside);
    assert.equal(resolveProject(workspace, 'project'), project);
    assert.throws(() => resolveProject(workspace, '../outside'), /inside the workspace/);
    assert.throws(() => resolveProject(workspace, outside), /inside the workspace/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('agent replies send Markdown tables and links together as a native rich message', async () => {
  const markdown = [
    'There are **5 pending issues**.',
    '',
    '| Ticket | Summary | Status | Priority |',
    '|---|---|---|---|',
    '| [DM-3](https://dungphamdev.atlassian.net/browse/DM-3) | Automatic sensitive data detection | In Progress | High |',
    '| [DM-4](https://dungphamdev.atlassian.net/browse/DM-4) | Reversible placeholders | To Do | High |',
    '',
    'Use `git status` to check the current branch.'
  ].join('\n');
  const calls = [];
  await sendAgentReply(async (method, payload) => calls.push({ method, payload }), 123, markdown);
  assert.deepEqual(calls, [{
    method: 'sendRichMessage',
    payload: { chat_id: 123, rich_message: { markdown } }
  }]);
});

test('rich-message rejection falls back to complete plain-text chunks', async () => {
  const markdown = '**Long reply**\n' + 'a'.repeat(8000);
  const calls = [];
  await sendAgentReply(async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'sendRichMessage') throw Object.assign(new Error('Rejected'), { telegramCode: 400 });
  }, 123, markdown);
  assert.equal(calls[0].method, 'sendRichMessage');
  assert.ok(calls.slice(1).every(call => call.method === 'sendMessage' && call.payload.text.length <= 3900));
  assert.equal(calls.slice(1).map(call => call.payload.text).join(''), markdown);
});

test('ambiguous connection failures do not trigger duplicate replies', async () => {
  let attempts = 0;
  await assert.rejects(sendAgentReply(async () => {
    attempts++;
    throw new Error('Connection failed');
  }, 123, '**Reply**'), /Connection failed/);
  assert.equal(attempts, 1);
});
