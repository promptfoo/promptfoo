import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { DrizzleQueryError } from 'drizzle-orm';
import logger from '../../logger';
import { gradeTurns, loadOnlineConfig } from './evaluate';
import { queueFolder, readJson, retryWhileLocked, TurnSchema } from './store';

import type { CapturedTurn } from './store';

const STALE_MS = 7 * 24 * 60 * 60 * 1000;

/** The ids of the turns in a folder. */
async function turnsIn(folder: string): Promise<string[]> {
  const files = await fs.readdir(folder);
  return files.flatMap((file) => /^([a-f0-9]{64})\.json$/.exec(file)?.[1] ?? []);
}

/** Returns false when the turn is no longer there. */
async function move(id: string, from: string, to: string): Promise<boolean> {
  try {
    const file = `${id}.json`;
    await retryWhileLocked(() => fs.rename(path.join(from, file), path.join(to, file)));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

const remove = (file: string) => retryWhileLocked(() => fs.rm(file, { force: true }));

/** Removes messages whose turn never finished and temporary files of interrupted writes. */
async function removeStale(folder: string): Promise<void> {
  // `--dir` can name a folder with other files in it, so match only the names that capture gives.
  const names = /^[a-f0-9]{64}(-|\.json\.)/;
  for (const file of (await fs.readdir(folder)).filter((name) => names.test(name))) {
    const stat = await fs.stat(path.join(folder, file)).catch(() => undefined);
    if (stat && Date.now() - stat.mtimeMs > STALE_MS) {
      await remove(path.join(folder, file));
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
  const [events, processing, failed, prompts] = await Promise.all(
    ['events', 'processing', 'failed', 'prompts'].map((name) => queueFolder(directory, name)),
  );
  await removeStale(prompts);
  await removeStale(events);

  /** Turns in processing/ that have to be graded. An interrupted run leaves some there. */
  const claimed = new Set(await turnsIn(processing));
  if (options.retryErrors) {
    for (const id of await turnsIn(failed)) {
      // An interrupted run may have left a newer reply of the same turn.
      if (!claimed.has(id) && (await move(id, failed, processing))) {
        claimed.add(id);
      }
    }
  }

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
    for (const id of await turnsIn(events)) {
      // The rename is the claim, so no lock is needed. It replaces an older reply of the turn.
      if (await move(id, events, processing)) {
        claimed.add(id);
      }
    }
    if (options.once && claimed.size === 0) {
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
      // The claimed turns stay in processing/ and are graded at the next start.
      return claimed.size;
    }
    for (const id of claimed) {
      if (ungraded.has(id)) {
        await move(id, processing, failed);
      } else {
        // This reply replaces an earlier one of the same turn that could not be graded.
        await remove(path.join(failed, `${id}.json`));
        await remove(path.join(processing, `${id}.json`));
      }
    }
    claimed.clear();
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
