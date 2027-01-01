// Keep capture independent of the evaluator, logger, database, dotenv and project config.
// Agent hooks must only persist data, never execute code from the agent's working directory.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';

import { Command } from 'commander';
import { z } from 'zod';
import {
  AgentSchema,
  appendLine,
  enqueue,
  MAX_EVENT_BYTES,
  OnlineError,
  onlineDirectory,
  parseJson,
  queueFolder,
  readJson,
  turnKey,
  writeJson,
} from './store';

import type { Agent, CapturedTurn } from './store';

const HookSchema = z.object({
  hook_event_name: z.enum(['UserPromptSubmit', 'Stop']),
  session_id: z.string(),
  // The id of the turn: Codex sends turn_id, Claude Code sends prompt_id.
  turn_id: z.string().optional(),
  prompt_id: z.string().optional(),
  // Set inside a subagent, whose events carry the session of the turn that started it.
  agent_id: z.unknown().optional(),
  prompt: z.string().optional(),
  last_assistant_message: z.string().nullish(),
});

/** What was sent during a turn: its prompt, and every message that arrived while it ran. */
async function readMessages(prompts: string, key: string): Promise<string> {
  const files = (await fs.readdir(prompts)).filter(
    (file) => file.startsWith(key) && file.endsWith('.json'),
  );
  if (files.length === 0) {
    throw new OnlineError('No prompt was captured for this reply');
  }
  const messages = await Promise.all(
    files.sort().map((file) => readJson(path.join(prompts, file))),
  );
  // A hook that is installed twice stores every message twice in a row. The same message further
  // on was sent again, and may take back what came in between.
  return messages.filter((message, index) => message !== messages[index - 1]).join('\n\n');
}

/** Remember what the user sent, and queue the turn once its reply arrives. */
export async function captureEvent(
  directory: string,
  agent: Agent,
  payload: unknown,
): Promise<void> {
  const capturedAt = new Date().toISOString();
  if (agent === 'generic') {
    return enqueue(directory, { ...(payload as CapturedTurn), agent, version: 1, capturedAt });
  }
  const event = HookSchema.parse(payload);
  if (event.agent_id != null) {
    return; // Only the turn the user started is graded.
  }
  const turnId = event.turn_id ?? event.prompt_id;
  if (!turnId) {
    throw new OnlineError(
      'The hook event has no turn id. Update the agent to a version that sends it',
    );
  }
  const turn = { agent, sessionId: event.session_id, turnId };
  const prompts = await queueFolder(directory, 'prompts');
  const key = turnKey(turn);
  if (event.hook_event_name === 'UserPromptSubmit') {
    // A message that is only an image has no text.
    if (event.prompt) {
      // Hooks can run at the same time, so each message has its own file. The names sort by time,
      // to the microsecond. An encrypted home folder on Linux allows 143 characters, and the
      // temporary name is 41 longer than this one.
      const time = (performance.timeOrigin + performance.now()).toFixed(3);
      const name = `${key}-${time}-${randomUUID().slice(0, 8)}.json`;
      await writeJson(path.join(prompts, name), event.prompt);
    }
    return;
  }
  const output = event.last_assistant_message;
  if (output == null) {
    return; // No text reply: Codex sends null and Claude Code omits the field.
  }
  const input = await readMessages(prompts, key);
  await enqueue(directory, { ...turn, input, output, version: 1, capturedAt });
}

async function readInput(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new OnlineError('Expected a JSON hook event on stdin');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(
    () => process.stdin.destroy(new OnlineError('Hook input timed out')),
    5000,
  );
  try {
    for await (const chunk of process.stdin) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_EVENT_BYTES) {
        throw new OnlineError('Hook input exceeds size limit');
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
  }
}

export function configureCapture(command: Command): Command {
  return command
    .description('Read one agent hook event from stdin and queue the turn once it has a reply')
    .requiredOption('--agent <name>', 'claude-code, codex, or generic')
    .option('-v, --verbose', 'Ignored for hook capture to preserve protocol output')
    .option('--env-file, --env-path <path>', 'Ignored for hook capture; no dotenv files are loaded')
    .option(
      '--dir <path>',
      'Private local queue directory, as an absolute path',
      onlineDirectory(),
    );
}

type CaptureOptions = { agent?: string; dir: string; unexpected?: boolean };

function parseCaptureArgs(argv: string[]): CaptureOptions | undefined {
  const command = configureCapture(new Command('promptfoo online capture')).exitOverride();
  command.configureOutput({ writeErr: () => {} });
  // Hook arguments belong to this command alone. No CLI action needs to run.
  const { operands, unknown } = command.parseOptions(argv);
  if (unknown.includes('-h') || unknown.includes('--help')) {
    command.outputHelp();
    return undefined;
  }
  return { ...command.opts<CaptureOptions>(), unexpected: operands.length + unknown.length > 0 };
}

/** Describe a failure without any text that came from the hook event. */
function failureReason(error: unknown): string {
  if (error instanceof OnlineError) {
    return error.message;
  }
  if (error instanceof z.ZodError) {
    const fields = error.issues.map((issue) => `${issue.path.join('.')} (${issue.code})`);
    return `Invalid hook data: ${fields.join(', ')}`;
  }
  const { code, name } = error as { code?: unknown; name?: unknown };
  return typeof code === 'string' && /^[\w.]+$/.test(code) ? code : `${name ?? 'Error'}`;
}

/** Neither agent shows a hook's stderr, so failures are also recorded where the user can look. */
async function recordFailure(directory: string, agent: string, reason: string): Promise<void> {
  // The line holds no conversation text, so a folder the queue refuses can still take it.
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const line = `${new Date().toISOString()} ${agent} ${reason}`;
  await appendLine(path.join(directory, 'capture-errors.log'), line);
}

export async function runCapture(args: string[] | CaptureOptions): Promise<void> {
  // `online watch` sets this for the judges it starts: grading must not queue more turns.
  if (process.env.PROMPTFOO_ONLINE_GRADING) {
    process.stdout.write('{}\n');
    return;
  }
  let directory = '';
  let agent: Agent | 'unknown' = 'unknown';
  try {
    directory = onlineDirectory();
    const options = Array.isArray(args) ? parseCaptureArgs(args) : args;
    if (!options) {
      return; // Help was displayed.
    }
    agent = AgentSchema.safeParse(options.agent).data ?? 'unknown';
    if (!path.isAbsolute(options.dir)) {
      throw new OnlineError('--dir and PROMPTFOO_CONFIG_DIR must be absolute paths');
    }
    directory = options.dir;
    if (options.unexpected || agent === 'unknown') {
      throw new OnlineError('Unexpected capture arguments; check --agent and the hook command');
    }
    await captureEvent(directory, agent, parseJson(await readInput(), 'Hook input'));
  } catch (error) {
    // Fail open: an observability hook must never block or continue the agent's turn.
    const reason = failureReason(error);
    process.stderr.write(`Promptfoo online capture failed: ${reason}\n`);
    // A hook runs in the agent's project, where a relative folder would end up.
    if (path.isAbsolute(directory)) {
      await recordFailure(directory, agent, reason).catch(() => {});
    }
  }
  process.stdout.write('{}\n');
}
