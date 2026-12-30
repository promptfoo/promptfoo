// Keep capture independent of the evaluator, logger, database, dotenv and project config.
// Agent hooks must only persist data, never execute code from the agent's working directory.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';

import { Command } from 'commander';
import { z } from 'zod';
import {
  AgentSchema,
  digest,
  enqueue,
  MAX_EVENT_BYTES,
  OnlineError,
  onlineDirectory,
  parseJson,
  prepareDirectory,
  readJson,
  writeJson,
} from './store';

import type { Agent, CapturedTurn } from './store';

const identifier = z.string().min(1).max(512);
const reply = z.string().max(250_000).nullish();
const HookSchema = z.object({
  hook_event_name: z.enum(['UserPromptSubmit', 'Stop']),
  session_id: identifier,
  // The vendor's id for the turn: Codex sends turn_id, Claude Code sends prompt_id.
  turn_id: identifier.optional(),
  prompt_id: identifier.optional(),
  // Set inside a subagent, whose events carry the session of the turn that started it.
  agent_id: z.unknown().optional(),
  prompt: z.unknown().optional(),
  last_assistant_message: reply,
});
const PromptSchema = z.object({ turnId: identifier, input: z.string().min(1).max(250_000) });
const NotifySchema = z.object({
  type: z.literal('agent-turn-complete'),
  'thread-id': identifier,
  'turn-id': identifier,
  'input-messages': z.array(z.string()).nullish(),
  'last-assistant-message': reply,
});

/** Returns the queued event id, or undefined when the event holds no finished turn. */
export async function captureEvent(
  directory: string,
  agent: Agent,
  payload: unknown,
): Promise<string | undefined> {
  const capturedAt = new Date().toISOString();
  if (agent === 'generic') {
    return enqueue(directory, { ...(payload as CapturedTurn), agent, version: 1, capturedAt });
  }
  if (agent === 'codex' && (payload as { type?: unknown } | null)?.type === 'agent-turn-complete') {
    const event = NotifySchema.parse(payload);
    const input = (event['input-messages'] ?? []).join('\n\n');
    const output = event['last-assistant-message'];
    if (!input || output == null) {
      return undefined; // Codex omits the messages when a turn has none or they do not fit.
    }
    const ids = { sessionId: event['thread-id'], turnId: event['turn-id'] };
    return enqueue(directory, { ...ids, input, output, version: 1, agent, capturedAt });
  }
  const event = HookSchema.parse(payload);
  if (event.agent_id != null) {
    return undefined; // Only the turn the user started is graded.
  }
  const vendorTurnId = event.turn_id ?? event.prompt_id;
  await prepareDirectory(directory);
  const prompts = path.join(directory, 'prompts');
  await prepareDirectory(prompts);
  // One prompt per turn, or per session for an agent that sends no turn id. Hash the
  // identifiers so no input can become a path or escape the data directory.
  const key = digest([agent, event.session_id, vendorTurnId]);
  const promptPath = path.join(prompts, `${key}.json`);
  if (event.hook_event_name === 'UserPromptSubmit') {
    // A prompt that cannot be stored must not leave the previous one available for pairing.
    await fs.rm(promptPath, { force: true });
    const prompt = { turnId: vendorTurnId ?? randomUUID(), input: event.prompt };
    await writeJson(promptPath, PromptSchema.parse(prompt));
    return undefined;
  }
  const output = event.last_assistant_message;
  if (output == null) {
    return undefined; // No text reply: Codex sends null and Claude Code omits the field.
  }
  const stored = await readJson(promptPath).catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'ENOENT'
      ? new OnlineError('No prompt was captured for this reply')
      : error;
  });
  const turn = { ...PromptSchema.parse(stored), sessionId: event.session_id, output };
  return enqueue(directory, { ...turn, version: 1, agent, capturedAt });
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
    .description(
      'Capture an agent hook event without running a model or loading project configuration',
    )
    .requiredOption('--agent <name>', 'claude-code, codex, or generic')
    .option('-v, --verbose', 'Ignored for hook capture to preserve protocol output')
    .option('--env-file, --env-path <path>', 'Ignored for hook capture; no dotenv files are loaded')
    .option('--dir <path>', 'Private local queue directory', onlineDirectory())
    .argument('[payload]', 'Codex notify JSON argument; other hooks read stdin');
}

type CaptureOptions = { agent?: string; dir: string; payload?: string; unexpected?: boolean };

function parseCaptureArgs(argv: string[]): CaptureOptions | undefined {
  const command = configureCapture(new Command('promptfoo online capture')).exitOverride();
  command.configureOutput({ writeErr: () => {} });
  // Hook arguments belong to this command alone. No CLI action needs to run.
  const { operands, unknown } = command.parseOptions(argv);
  if (unknown.includes('-h') || unknown.includes('--help')) {
    command.outputHelp();
    return undefined;
  }
  const unexpected = unknown.length > 0 || operands.length > 1;
  return { ...command.opts<CaptureOptions>(), payload: operands[0], unexpected };
}

/** Describe a failure without any text that came from the hook payload. */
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
  // O_NOFOLLOW refuses a link, and O_NONBLOCK a pipe that nobody reads.
  const special = constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const flag = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | special;
  const line = `${new Date().toISOString()} ${agent} ${reason}\n`;
  await fs.appendFile(path.join(directory, 'capture-errors.log'), line, { flag, mode: 0o600 });
}

export async function runCapture(args: string[] | CaptureOptions): Promise<void> {
  // `online watch` sets this for the judges it starts: grading must not queue more turns.
  if (process.env.PROMPTFOO_ONLINE_GRADING) {
    process.stdout.write('{}\n');
    return;
  }
  let directory = onlineDirectory();
  let agent: Agent | 'unknown' = 'unknown';
  try {
    const options = Array.isArray(args) ? parseCaptureArgs(args) : args;
    if (!options) {
      return; // Help was displayed.
    }
    directory = path.resolve(options.dir);
    agent = AgentSchema.safeParse(options.agent).data ?? 'unknown';
    if (options.unexpected || agent === 'unknown') {
      throw new OnlineError('Unexpected capture arguments; check --agent and the hook command');
    }
    const input = options.payload ?? (await readInput());
    if (Buffer.byteLength(input) > MAX_EVENT_BYTES) {
      throw new OnlineError('Hook input exceeds size limit');
    }
    await captureEvent(directory, agent, parseJson(input, 'Hook input'));
  } catch (error) {
    // Fail open: an observability hook must never block or continue the agent's turn.
    const reason = failureReason(error);
    process.stderr.write(`Promptfoo online capture failed: ${reason}\n`);
    await recordFailure(directory, agent, reason).catch(() => {});
  }
  process.stdout.write('{}\n');
}
