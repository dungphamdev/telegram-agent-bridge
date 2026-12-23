import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function runModeTurn(executable, options, launch = spawn) {
  const { cwd, prompt, session, mode, onSession, onProgress, onQuestion, describeActivity } = options;
  const env = { ...process.env };
  delete env.TELEGRAM_BOT_TOKEN;
  const child = launch(executable, ['app-server', '--listen', 'stdio://'], {
    cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  let serial = 0, threadId, turnId, stopped = false, ended = false;
  let final = '', plan = '';
  const calls = new Map();
  let resolveDone, rejectDone;
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  const send = data => child.stdin.write(JSON.stringify(data) + '\n');
  function request(method, params) {
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { calls.delete(id); reject(new Error(`Codex ${method} timed out.`)); }, 30_000);
      calls.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
  }
  function finish(error) {
    if (ended) return;
    ended = true;
    for (const call of calls.values()) { clearTimeout(call.timer); call.reject(new Error('Codex session closed.')); }
    calls.clear();
    child.stdin.end();
    if (error || stopped) child.kill();
    if (stopped) resolveDone('Task stopped.');
    else if (error) rejectDone(error);
    else resolveDone((mode === 'plan' ? plan || final : final || plan) || 'Codex finished without a text response.');
  }
  child.stderr.resume();
  child.stdin.on('error', () => finish(new Error('Codex app-server connection closed.')));
  child.once('error', () => finish(new Error('Could not launch Codex app-server.')));
  child.once('close', () => finish(new Error('Codex app-server closed unexpectedly.')));
  createInterface({ input: child.stdout }).on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.id !== undefined && !event.method) {
      const call = calls.get(event.id);
      if (!call) return;
      calls.delete(event.id); clearTimeout(call.timer);
      if (event.error) call.reject(new Error(`Codex request failed: ${event.error.message}`));
      else call.resolve(event.result);
      return;
    }
    if (event.id !== undefined && event.method) {
      const questions = event.params?.questions;
      if (event.method === 'item/tool/requestUserInput' && event.params.isBlocking && questions?.length && !questions.some(question => question.isSecret) && onQuestion) {
        onQuestion(questions, answers => {
          if (!ended) send({ id: event.id, result: { answers } });
        });
      } else {
        send({ id: event.id, error: { code: -32601, message: 'This interactive request is unavailable in Telegram.' } });
      }
      return;
    }
    const params = event.params;
    if (!threadId || params?.threadId !== threadId) return;
    if (event.method === 'item/started' || event.method === 'item/completed') {
      const item = params.item;
      const mapped = { ...item, type: item.type.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase()), exit_code: item.exitCode };
      const activity = describeActivity({ type: event.method.replace('/', '.'), item: mapped });
      if (activity) onProgress(activity.phase, activity.entry);
      if (event.method === 'item/completed') {
        if (item.type === 'agentMessage') final = item.text;
        if (item.type === 'plan') plan = item.text;
      }
    }
    if (event.method === 'turn/plan/updated') {
      onProgress('Planning', { id: 'turn-plan', text: params.plan.map(step => `${step.status === 'completed' ? '[x]' : '[ ]'} ${step.step}`).join('\n') });
    }
    if (event.method === 'turn/completed') {
      finish(params.turn.status === 'completed' ? undefined : new Error('Codex did not complete the turn.'));
    }
  });
  async function start() {
    await request('initialize', { clientInfo: { name: 'telegram_agent_bridge', title: 'Telegram Agent Bridge', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } });
    send({ method: 'initialized' });
    const settings = { cwd, approvalPolicy: 'never', sandbox: mode === 'plan' ? 'read-only' : 'danger-full-access' };
    const thread = session ? await request('thread/resume', { ...settings, threadId: session, excludeTurns: true }) : await request('thread/start', settings);
    threadId = thread.thread.id;
    onSession(threadId);
    if (stopped) return finish();
    const result = await request('turn/start', {
      threadId, input: [{ type: 'text', text: prompt, text_elements: [] }],
      collaborationMode: { mode, settings: { model: thread.model, reasoning_effort: thread.reasoningEffort ?? null, developer_instructions: null } }
    });
    turnId = result.turn.id;
    if (stopped && !ended) await request('turn/interrupt', { threadId, turnId });
  }
  start().catch(finish);
  return { done, get stopped() { return stopped; }, stop() {
    if (stopped || ended) return;
    stopped = true;
    if (turnId) request('turn/interrupt', { threadId, turnId }).catch(finish);
    else if (!threadId) finish();
  } };
}
