import { spawn } from 'node:child_process';

export const restartExitCode = 75;

export async function superviseBridge(script, launch = spawn) {
  let child;
  let stopping = false;
  let restarted = false;
  const stop = () => {
    stopping = true;
    if (child && process.platform !== 'win32') child.kill('SIGINT');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    while (!stopping) {
      const args = [script, '--worker'];
      if (restarted) args.push('--restarted');
      child = launch(process.execPath, args, { stdio: 'inherit', env: process.env, windowsHide: true });
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', code => resolve(code));
      });
      child = null;
      if (stopping || code !== restartExitCode) return code ?? 0;
      restarted = true;
      console.log('Restarting Telegram bridge...');
    }
    return 0;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
