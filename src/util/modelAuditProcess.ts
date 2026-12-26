import { spawn } from 'child_process';

import { getModelAuditDelegationEnv } from './modelAuditCliParser';

export interface ModelAuditExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** The CLI and server own cancellation. Both must drain output before interpreting the exit. */
export function startModelAudit(args: string[], captureOutput = true) {
  const env = getModelAuditDelegationEnv();
  const child = spawn('modelaudit', args, captureOutput ? { env } : { env, stdio: 'inherit' });
  const result = new Promise<ModelAuditExit>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.once('close', (code, signal) =>
      resolve({ code, signal: signal ?? null, stdout, stderr }),
    );
  });
  return { child, result };
}
