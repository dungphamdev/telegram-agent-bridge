import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { readCodexUsage, formatUsage } from './usage.mjs';
import { runModeTurn } from './plan.mjs';

export function findCodex() {
  if (process.env.CODEX_EXE) return process.env.CODEX_EXE;
  const installed = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
  return existsSync(installed) ? installed : 'codex';
}

export function describeActivity(event) {
  const item = event.item;
  if (!item || !['item.started', 'item.updated', 'item.completed'].includes(event.type)) return;
  const complete = event.type === 'item.completed';
  const detail = (phase, text, kind = 'activity') => ({ phase, entry: { id: item.id, text, kind } });
  switch (item.type) {
    case 'agent_message':
      if (complete && item.text && item.phase !== 'final_answer') return detail('Thinking', item.text, 'message');
      return;
    case 'command_execution': {
      const command = item.command || 'Command';
      if (!complete) return detail('Running a command', `Running: ${command}`);
      const result = item.exit_code == null ? (item.status || 'Finished') : `exit ${item.exit_code}`;
      return detail('Thinking', `${result}: ${command}`);
    }
    case 'file_change': {
      const files = (item.changes || []).map(change => `${change.kind || 'Edit'} ${change.path}`).join('\n');
      const label = complete ? (item.status === 'failed' ? 'File update failed' : 'Files updated') : 'Updating files';
      return detail(complete ? 'Thinking' : 'Updating files', `${label}\n${files}`.trim());
    }
    case 'mcp_tool_call':
      return detail(complete ? 'Thinking' : 'Using a connected tool', `${complete ? item.status || 'Finished' : 'Calling'}: ${item.server || 'MCP'}/${item.tool || 'tool'}`);
    case 'web_search':
      return detail(complete ? 'Thinking' : 'Searching the web', `Search: ${item.query || 'Web'}`);
    case 'todo_list': {
      const tasks = (item.items || []).map(task => `${task.completed ? '[x]' : '[ ]'} ${task.text}`).join('\n');
      return detail('Planning', `Plan\n${tasks}`.trim());
    }
    case 'reasoning':
      return { phase: 'Thinking' };
  }
}

export class CodexAgent {
  name = 'codex';

  constructor(executable = findCodex()) {
    this.executable = executable;
  }

  async usage(cwd) {
    return formatUsage(await readCodexUsage(this.executable, cwd));
  }

  run({ cwd, prompt, session, mode = 'default', useAppServer, onQuestion, onSession, onProgress = () => {} }) {
    if (mode === 'plan' || useAppServer) return runModeTurn(this.executable, { cwd, prompt, session, mode, onQuestion, onSession, onProgress, describeActivity });
    const args = ['-a', 'never', '-s', 'danger-full-access', '-C', cwd, 'exec'];
    if (session) args.push('resume', session);
    args.push('--json', '--skip-git-repo-check', '-');

    const env = { ...process.env };
    delete env.TELEGRAM_BOT_TOKEN;
    const child = spawn(this.executable, args, {
      cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
    });
    let cancelled = false;
    let final = '';
    let failure = '';
    let stderr = '';

    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type === 'thread.started' && event.thread_id) onSession(event.thread_id);
      if (event.type === 'turn.started') onProgress('Thinking');
      const activity = describeActivity(event);
      if (activity) onProgress(activity.phase, activity.entry);
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
        final = event.item.text ?? final;
      }
      if (event.type === 'turn.failed') failure = event.error?.message ?? 'Codex reported a failed turn.';
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.stdin.on('error', () => {});
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => {
        if (cancelled) return resolve('Task stopped. Changes already made may still be present.');
        if (code !== 0 || failure) {
          console.error('Codex failed:', code, failure, stderr);
          return reject(new Error('Codex failed. Check the laptop console and CLI login status.'));
        }
        resolve(final || 'Codex finished without a text response.');
      });
    });
    child.stdin.end(prompt, 'utf8');

    return {
      done,
      get stopped() { return cancelled; },
      stop() {
        cancelled = true;
        if (!child.pid || child.exitCode !== null) return;
        if (process.platform === 'win32') {
          execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, error => {
            if (error && child.exitCode === null) child.kill();
          });
        } else {
          child.kill('SIGTERM');
        }
      }
    };
  }
}
