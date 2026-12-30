import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { z } from 'zod';
import { getConfigDirectoryPath } from '../../util/config/manage';

export const MAX_EVENT_BYTES = 1024 * 1024;
const text = z.string().max(250_000);
export const AgentSchema = z.enum(['claude-code', 'codex', 'generic']);
export type Agent = z.infer<typeof AgentSchema>;
export const TurnSchema = z.object({
  version: z.literal(1),
  agent: AgentSchema,
  sessionId: z.string().min(1).max(512),
  turnId: z.string().min(1).max(512),
  input: text.min(1),
  output: text,
  capturedAt: z.iso.datetime(),
});
export type CapturedTurn = z.infer<typeof TurnSchema>;

/** An error whose message is fixed text, so it is safe to print and to log. */
export class OnlineError extends Error {}

export function onlineDirectory(): string {
  return path.join(getConfigDirectoryPath(), 'online');
}

type TurnIds = Pick<CapturedTurn, 'agent' | 'sessionId' | 'turnId'>;

/** The file name of a turn. Its ids are hashed, so none of them can become a path. */
export function turnFile({ agent, sessionId, turnId }: TurnIds): string {
  const ids = JSON.stringify([agent, sessionId, turnId]);
  return `${createHash('sha256').update(ids).digest('hex')}.json`;
}

export async function prepareDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory()) {
    throw new OnlineError('Online data directory must be a real directory');
  }
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new OnlineError('Online data directory must have mode 0700');
  }
  if (process.getuid && stat.uid !== process.getuid()) {
    throw new OnlineError('Online data directory must belong to the current user');
  }
}

/** `JSON.parse` quotes its input in error messages, which must not reach a log. */
export function parseJson(body: string, source: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new OnlineError(`${source} is not valid JSON`);
  }
}

export async function readJson(file: string): Promise<unknown> {
  // O_NOFOLLOW refuses a link and O_NONBLOCK a pipe that would never deliver.
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_EVENT_BYTES) {
      throw new OnlineError('Online record must be a regular file within the size limit');
    }
    return parseJson(await handle.readFile('utf8'), 'Online record');
  } finally {
    await handle.close();
  }
}

/** Publish only complete files. Readers never see a partially written record. */
export async function writeJson(file: string, value: unknown): Promise<void> {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > MAX_EVENT_BYTES) {
    throw new OnlineError('Online record exceeds size limit');
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, body, { flag: 'wx', mode: 0o600 });
    // Windows can deny replacement while another hook is reading or renaming the
    // destination. Retry briefly without unlinking the existing complete record.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(temporary, file);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) {
          throw error;
        }
        await setTimeout(20 * (attempt + 1));
      }
    }
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

/** One record per turn: a later reply replaces an earlier one that has not been graded yet. */
export async function enqueue(directory: string, turn: CapturedTurn): Promise<void> {
  const parsed = TurnSchema.parse(turn);
  const events = path.join(directory, 'events');
  await prepareDirectory(directory);
  await prepareDirectory(events);
  await writeJson(path.join(events, turnFile(parsed)), parsed);
}
