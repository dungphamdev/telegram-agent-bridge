import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { splitMessage, resolveProject, sendAgentReply } from './bridge.mjs';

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
