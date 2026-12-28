import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

export function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      // An exited descendant can retain a PID while awaiting reaping.
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
    }
    if (process.platform === 'darwin') {
      // Use the process state to identify zombies on macOS too.
      const status = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], {
        encoding: 'utf8',
        timeout: 1_000,
      });
      if (status.error) {
        throw new Error(`Could not inspect fixture process ${pid}: ${status.error.message}`, {
          cause: status.error,
        });
      }
      if (status.status === 1 && !status.stdout.trim() && !status.stderr.trim()) {
        return false; // The process exited between kill(0) and ps.
      }
      if (status.status !== 0) {
        throw new Error(`Could not inspect fixture process ${pid}: ${status.stderr}`);
      }
      return !status.stdout.trim().startsWith('Z');
    }
    return true;
  } catch (error) {
    if (['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return false;
    }
    throw error;
  }
}
