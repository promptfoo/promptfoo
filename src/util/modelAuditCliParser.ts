import { spawn } from 'child_process';

import { z } from 'zod';

export interface ModelAuditExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** The CLI and server own cancellation. Both must drain output before interpreting the exit. */
export function startModelAudit(args: string[], captureOutput = true) {
  // ModelAudit can send scan findings for triage when it inherits an OpenAI key.
  const env: NodeJS.ProcessEnv = { ...process.env, PROMPTFOO_DELEGATED: 'true' };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'OPENAI_API_KEY') {
      delete env[key];
    }
  }
  const child = spawn('modelaudit', args, captureOutput ? { env } : { env, stdio: 'inherit' });
  let interrupted: NodeJS.Signals | null = null;
  let deadline: NodeJS.Timeout | undefined;
  function cancel(signal: NodeJS.Signals) {
    if (interrupted) {
      return;
    }
    interrupted = signal;
    deadline = setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    child.kill(signal);
  }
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
      // Trapping a signal and writing a partial report is still an interruption.
      resolve({ code, signal: signal ?? interrupted, stdout, stderr }),
    );
  }).finally(() => clearTimeout(deadline));
  return { cancel, result };
}

const ModelAuditCliOptionsSchema = z.object({
  // Core output control
  blacklist: z.array(z.string()).optional(),
  format: z.enum(['text', 'json', 'sarif']).optional(),
  sarifBaseline: z.string().optional(),
  output: z.string().optional(),
  verbose: z.boolean().optional(),
  quiet: z.boolean().optional(),

  // Security behavior
  strict: z.boolean().optional(),

  // Progress & reporting
  progress: z.boolean().optional(),
  sbom: z.string().optional(),

  // Override smart detection
  timeout: z.number().positive().optional(),
  maxSize: z
    .string()
    .regex(/^\s*\d+(\.\d+)?\s*(TB|GB|MB|KB|B)\s*$/i, 'Invalid size format (e.g., 1GB, 500MB, 1 GB)')
    .optional(),

  // Preview/debugging
  dryRun: z.boolean().optional(),
  cache: z.boolean().optional(), // when false, adds --no-cache
  stream: z.boolean().optional(), // scan and delete files immediately
  scanners: z.array(z.string()).optional(),
  excludeScanner: z.array(z.string()).optional(),
  listScanners: z.boolean().optional(),

  // Sharing options (promptfoo-only, not passed to modelaudit)
  share: z.boolean().optional(),
  noShare: z.boolean().optional(),
});

/**
 * Translate validated options in schema order into CLI arguments.
 * 'share' and 'noShare' are omitted as they are promptfoo-only options.
 */
export function parseModelAuditArgs(paths: string[], options: unknown): string[] {
  const validatedOptions = ModelAuditCliOptionsSchema.parse(options);
  const args: string[] = ['scan', ...paths];

  for (const [key, value] of Object.entries(validatedOptions)) {
    if (value === undefined || key === 'share' || key === 'noShare') {
      continue;
    }
    if (key === 'cache') {
      if (value === false) {
        args.push('--no-cache');
      }
      continue;
    }

    const flag = '--' + key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());
    if (typeof value === 'boolean') {
      if (value) {
        args.push(flag);
      }
    } else if (Array.isArray(value)) {
      value.forEach((item) => args.push(flag, String(item)));
    } else {
      args.push(flag, String(value));
    }
  }

  return args;
}
