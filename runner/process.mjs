// Sandboxed child-process helper for runner jobs (M0/M1).
// No shell, fixed argv, hard wall-clock limit, capped stdout/stderr.
import { spawn } from 'node:child_process';
import { RunnerHostError } from './errors.mjs';

export const MAX_STDOUT_BYTES = 256 * 1024;
export const MAX_STDERR_BYTES = 4096;
export const MIN_TIMEOUT_MS = 10;
export const MAX_TIMEOUT_MS = 180000; // Side Hustle clip job (download + encode) may run longer

export function runProcess({
  cmd,
  args = [],
  input = '',
  timeoutMs = 20000,
  maxStdoutBytes = MAX_STDOUT_BYTES,
  maxStderrBytes = MAX_STDERR_BYTES,
  cwd,
  env,
}) {
  const limit = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Number(timeoutMs) || 20000));
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    } catch (err) {
      reject(new RunnerHostError('runner_job_error', `Could not start the job process: ${err?.message || err}`, 502));
      return;
    }
    const out = [];
    let outLen = 0;
    const errChunks = [];
    let errLen = 0;
    let settled = false;
    let timedOut = false;
    let tooLarge = false;

    const kill = () => { try { child.kill('SIGKILL'); } catch {} };
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, limit);

    child.stdout.on('data', (chunk) => {
      if (tooLarge) return;
      const room = maxStdoutBytes - outLen;
      if (chunk.length > room) {
        if (room > 0) { out.push(chunk.subarray(0, room)); outLen += room; }
        tooLarge = true;
        kill();
      } else { out.push(chunk); outLen += chunk.length; }
    });
    child.stderr.on('data', (chunk) => {
      if (errLen >= maxStderrBytes) return;
      const room = maxStderrBytes - errLen;
      errChunks.push(chunk.subarray(0, room));
      errLen += Math.min(chunk.length, room);
    });
    child.on('error', (err) => finish(reject, new RunnerHostError('runner_job_error', `Could not start the job process: ${err?.message || err}`, 502)));
    child.on('close', (code, signal) => {
      if (timedOut) return finish(reject, new RunnerHostError('runner_timeout', `The job did not finish within ${limit} ms.`, 504));
      if (tooLarge) return finish(reject, new RunnerHostError('too_large', `The job output exceeded ${Math.round(maxStdoutBytes / 1024)} KB.`, 413));
      finish(resolve, { code, signal, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errChunks).toString('utf8') });
    });

    try {
      child.stdin.on('error', () => {}); // EPIPE if the child exits before reading stdin
      child.stdin.end(String(input ?? ''));
    } catch {}
  });
}
