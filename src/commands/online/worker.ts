import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { DrizzleQueryError } from 'drizzle-orm';
import logger from '../../logger';
import { gradeTurns, loadOnlineConfig } from './evaluate';
import { prepareDirectory, readJson, TurnSchema } from './store';

import type { CapturedTurn } from './store';

const STALE_MS = 7 * 24 * 60 * 60 * 1000;

async function records(folder: string): Promise<string[]> {
  return (await fs.readdir(folder)).filter((file) => /^[a-f0-9]{64}\.json$/.test(file));
}

/** Returns false when the file is no longer there. */
async function move(from: string, to: string): Promise<boolean> {
  try {
    await fs.rename(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/** Renaming is the claim: a file can only be moved once, so no lock is needed. */
async function claim(events: string, processing: string): Promise<string[]> {
  const claimed: string[] = [];
  for (const file of await records(events)) {
    if (await move(path.join(events, file), path.join(processing, file))) {
      claimed.push(file.slice(0, -'.json'.length));
    }
  }
  return claimed;
}

/** Queue turns again unless a newer reply for the same turn is already waiting. */
async function requeue(from: string, events: string): Promise<void> {
  for (const file of await records(from)) {
    const newer = await fs.stat(path.join(events, file)).catch(() => undefined);
    await (newer
      ? fs.rm(path.join(from, file), { force: true })
      : move(path.join(from, file), path.join(events, file)));
  }
}

/** Prompts whose turn never finished and temporary files of interrupted writes. */
async function removeStale(folder: string, pattern: RegExp): Promise<void> {
  for (const file of (await fs.readdir(folder)).filter((name) => pattern.test(name))) {
    const stat = await fs.stat(path.join(folder, file)).catch(() => undefined);
    if (stat && Date.now() - stat.mtimeMs > STALE_MS) {
      await fs.rm(path.join(folder, file), { force: true });
    }
  }
}

/** Returns how many turns could not be graded during this run. */
export async function runOnlineWorker(options: {
  directory: string;
  configPath: string;
  once: boolean;
  retryErrors: boolean;
  interval: number;
  signal?: AbortSignal;
}): Promise<number> {
  const config = await loadOnlineConfig(options.configPath);
  const directory = path.resolve(options.directory);
  const [events, processing, failed, prompts] = ['events', 'processing', 'failed', 'prompts'].map(
    (name) => path.join(directory, name),
  );
  for (const folder of [directory, events, processing, failed, prompts]) {
    await prepareDirectory(folder);
  }
  await requeue(processing, events); // Left behind by an interrupted run.
  if (options.retryErrors) {
    await requeue(failed, events);
  }
  await removeStale(prompts, /./);
  await removeStale(events, /\.tmp$/);

  /** Grade the turns as one eval. Returns the ones that got no verdict. */
  async function grade(turns: Map<string, CapturedTurn>): Promise<Iterable<string>> {
    try {
      const result = await gradeTurns(turns, config, options.signal);
      logger.info(
        `Online eval ${result.evalId}: ${result.passed} passed, ${result.failed} failed, ${result.ungraded.size} not graded`,
      );
      return result.ungraded;
    } catch (error) {
      if (!options.signal?.aborted) {
        // The message of a failed query lists its parameters, and those hold the captured text.
        const reason = error instanceof DrizzleQueryError ? error.cause : error;
        logger.error(`Online grading failed: ${reason instanceof Error ? reason.message : reason}`);
      }
      return turns.keys();
    }
  }

  /** Grade everything queued. Returns how many turns could not be graded. */
  async function gradeQueued(): Promise<number> {
    const claimed = await claim(events, processing);
    if (options.once && claimed.length === 0) {
      logger.info('No turns are queued.');
    }
    const turns = new Map<string, CapturedTurn>();
    const ungraded = new Set<string>();
    for (const id of claimed) {
      const record = await readJson(path.join(processing, `${id}.json`)).catch(() => undefined);
      const turn = TurnSchema.safeParse(record);
      if (turn.success) {
        turns.set(id, turn.data);
      } else {
        ungraded.add(id);
        logger.error(`Online turn ${id} is not a valid record`);
      }
    }
    if (turns.size > 0) {
      for (const id of await grade(turns)) {
        ungraded.add(id);
      }
    }
    if (options.signal?.aborted) {
      // The claimed turns stay in processing/ and are queued again at the next start.
      return claimed.length;
    }
    for (const id of claimed) {
      const file = `${id}.json`;
      if (ungraded.has(id)) {
        await move(path.join(processing, file), path.join(failed, file));
      } else {
        // This reply replaces an earlier one of the same turn that could not be graded.
        await fs.rm(path.join(failed, file), { force: true });
        await fs.rm(path.join(processing, file), { force: true });
      }
    }
    if (ungraded.size > 0) {
      logger.error(
        `${ungraded.size} turn(s) could not be graded and were moved to ${failed}. Fix the cause, then run again with --retry-errors.`,
      );
    }
    return ungraded.size;
  }

  logger.info(`Watching online agent turns in ${directory}`);
  let failures = 0;
  while (!options.signal?.aborted) {
    failures += await gradeQueued();
    if (options.once) {
      break;
    }
    await setTimeout(options.interval, undefined, { signal: options.signal }).catch(() => {});
  }
  return failures;
}
