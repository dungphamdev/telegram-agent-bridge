import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import path from 'node:path';

export function findCodex() {
  if (process.env.CODEX_EXE) return process.env.CODEX_EXE;
  const installed = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
  return existsSync(installed) ? installed : 'codex';
}

export class CodexAgent {
  name = 'codex';

  constructor(executable = findCodex()) {
    this.executable = executable;
  }

  run({ cwd, prompt, session, onSession }) {
    const args = ['-a', 'never', '-s', 'workspace-write', '-C', cwd, 'exec'];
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
