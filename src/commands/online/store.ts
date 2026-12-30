import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { z } from 'zod';
import { getConfigDirectoryPath } from '../../util/config/manage';

export const MAX_EVENT_BYTES = 1024 * 1024;
/** Refuse a link, and do not wait for the other end of a pipe. Windows has neither flag. */
const NO_SPECIAL_FILES = constants.O_NOFOLLOW | constants.O_NONBLOCK;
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

/** Names the files of a turn. Its ids are hashed, so none of them can become a path. */
export function turnKey({ agent, sessionId, turnId }: TurnIds): string {
  const ids = JSON.stringify([agent, sessionId, turnId]);
  return createHash('sha256').update(ids).digest('hex');
}

/** A folder of the queue, created if it is missing and refused if others could use it. */
export async function queueFolder(directory: string, name: string): Promise<string> {
  const folder = path.join(directory, name);
  for (const target of [directory, folder]) {
    await fs.mkdir(target, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(target);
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
  return folder;
}

/** `JSON.parse` quotes its input in error messages, which must not reach a log. */
export function parseJson(body: string, source: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new OnlineError(`${source} is not valid JSON`);
  }
}

export async function readText(file: string): Promise<string> {
  // Windows follows links, so look first. The flags catch a file that is swapped after that.
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > MAX_EVENT_BYTES) {
    throw new OnlineError('Online record must be a regular file within the size limit');
  }
  return fs.readFile(file, { encoding: 'utf8', flag: constants.O_RDONLY | NO_SPECIAL_FILES });
}

export async function readJson(file: string): Promise<unknown> {
  return parseJson(await readText(file), 'Online record');
}

/** Hooks can append at the same time. `fs.appendFile` writes a long line in parts that would mix. */
export async function appendLine(file: string, line: string): Promise<void> {
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | NO_SPECIAL_FILES;
  const handle = await fs.open(file, flags, 0o600);
  try {
    await handle.write(`${line}\n`);
  } finally {
    await handle.close();
  }
}

/** Windows can deny a change while another process has the file open. Retry for 2.5 seconds. */
export async function retryWhileLocked(change: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await change();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 7 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) {
        throw error;
      }
      await setTimeout(20 * 2 ** attempt);
    }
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
    await retryWhileLocked(() => fs.rename(temporary, file));
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

/** One record per turn: a later reply replaces an earlier one that has not been graded yet. */
export async function enqueue(directory: string, turn: CapturedTurn): Promise<void> {
  const parsed = TurnSchema.parse(turn);
  const events = await queueFolder(directory, 'events');
  await writeJson(path.join(events, `${turnKey(parsed)}.json`), parsed);
}
