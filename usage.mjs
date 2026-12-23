import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function readCodexUsage(executable, cwd, launch = spawn) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.TELEGRAM_BOT_TOKEN;
    const child = launch(executable, ['app-server', '--listen', 'stdio://'], {
      cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
    });
    let finished = false;
    const send = message => child.stdin.write(JSON.stringify(message) + '\n');
    function finish(error, result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin.end();
      if (error) {
        child.kill();
        reject(error);
      } else resolve(result);
    }
    const timer = setTimeout(() => finish(new Error('Codex usage request timed out.')), 30_000);
    child.stderr.resume();
    child.on('error', () => finish(new Error('Could not launch Codex app-server.')));
    child.on('close', () => finish(new Error('Codex app-server closed before returning usage.')));
    child.stdin.on('error', () => finish(new Error('Codex usage connection closed.')));
    createInterface({ input: child.stdout }).on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!message.method && [1, 2].includes(message.id) && message.error) {
        finish(new Error('Codex could not read usage. Check its login status and network connection.'));
      } else if (!message.method && message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
      } else if (!message.method && message.id === 2) {
        finish(null, message.result);
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'telegram_agent_bridge', title: 'Telegram Agent Bridge', version: '1.0.0' }, capabilities: null } });
  });
}

export function formatUsage(result) {
  const snapshots = Object.values(result?.rateLimitsByLimitId || {}).filter(Boolean);
  if (!snapshots.length && result?.rateLimits) snapshots.push(result.rateLimits);
  const lines = ['Codex usage'];
  for (const snapshot of snapshots) {
    lines.push('', snapshot.limitName || snapshot.limitId || 'Codex');
    for (const [label, window] of [['Primary', snapshot.primary], ['Secondary', snapshot.secondary]]) {
      if (!Number.isFinite(window?.usedPercent)) continue;
      const mins = window.windowDurationMins;
      const duration = mins > 0 ? (mins % 1440 === 0 ? `${mins / 1440}d` : mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`) : label;
      const remaining = Math.max(0, Math.min(100, 100 - window.usedPercent));
      const reset = window.resetsAt ? ` · resets ${new Date(window.resetsAt * 1000).toLocaleString()}` : '';
      lines.push(`${duration}: ${remaining}% remaining (${window.usedPercent}% used)${reset}`);
    }
  }
  if (!snapshots.length) lines.push('Usage limits are unavailable for this account.');
  if (result?.ordinaryUsageAllowed === false) lines.push('', 'Included usage is currently unavailable.');
  if (result?.rateLimitResetCredits?.availableCount != null) lines.push(`Reset credits available: ${result.rateLimitResetCredits.availableCount}`);
  return lines.join('\n');
}
