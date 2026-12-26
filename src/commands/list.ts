import { type Command, Option } from 'commander';
import logger from '../logger';
import Eval, { EvalQueries } from '../models/eval';
import { wrapTable } from '../table';
import { sha256 } from '../util/createHash';
import { getPrompts, getTestCases } from '../util/database';
import { printBorder, setupEnv } from '../util/index';
import { printResourceHint } from './show';

type ListOptions = {
  envPath?: string;
  n?: string;
  idsOnly?: boolean;
  json?: boolean;
};

function writeJson(records: unknown[]): Promise<void> {
  // Even writes below the stream's high-water mark can still be pending at CLI shutdown.
  return new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(records, null, 2)}\n`, 'utf8', (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

// A generated eval ID takes 31 characters plus one space of padding on each side.
const EVAL_ID_COLUMN_WIDTH = 33;

export function listCommand(program: Command) {
  const listCommand = program.command('list').description('List various resources');

  function resource(name: string, label: string, limit: string) {
    return listCommand
      .command(name)
      .description(`List ${label}s`)
      .option('--env-file, --env-path <path>', 'Path to .env file')
      .option('-n <limit>', limit)
      .option('--ids-only', `Only show ${label} IDs`)
      .addOption(new Option('--json', 'Output records as JSON').conflicts('idsOnly'));
  }

  resource('evals', 'evaluation', 'Number of evaluations to display').action(
    async (cmdObj: ListOptions) => {
      setupEnv(cmdObj.envPath);

      const evals = await Eval.getMany(Number(cmdObj.n) || undefined);
      if (cmdObj.idsOnly) {
        evals.forEach((evl) => logger.info(evl.id));
        return;
      }

      const vars = await EvalQueries.getVarsFromEvals(evals);
      const records = evals
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((evl) => ({
          id: evl.id,
          description: evl.config.description || '',
          promptIds: evl.getPrompts().map((prompt) => sha256(prompt.raw)),
          vars: vars[evl.id] || [],
        }));
      if (cmdObj.json) {
        return writeJson(records);
      }

      const tableData = records.map(({ id, description, promptIds, vars }) => ({
        'eval id': id,
        description: description.slice(0, 100) + (description.length > 100 ? '...' : ''),
        prompts: promptIds.map((id) => id.slice(0, 6)).join(', '),
        vars: vars.join(', '),
      }));

      const columnWidths = {
        'eval id': EVAL_ID_COLUMN_WIDTH,
        description: 25,
        prompts: 10,
        vars: 12,
      };

      logger.info(wrapTable(tableData, columnWidths) as string);
      printBorder();

      printResourceHint('eval');
      printResourceHint('prompt');
    },
  );

  resource('prompts', 'prompt', 'Number of recent evaluations to search').action(
    async (cmdObj: ListOptions) => {
      setupEnv(cmdObj.envPath);

      const prompts = (await getPrompts(Number(cmdObj.n) || undefined)).sort((a, b) =>
        a.recentEvalId.localeCompare(b.recentEvalId),
      );

      if (cmdObj.idsOnly) {
        prompts.forEach((prompt) => logger.info(prompt.id));
        return;
      }

      const records = prompts.map(({ id, prompt, count, recentEvalId }) => ({
        id,
        raw: prompt.raw,
        evalCount: count,
        recentEvalId,
      }));
      if (cmdObj.json) {
        return writeJson(records);
      }

      const tableData = records.map(({ id, raw, evalCount, recentEvalId }) => ({
        'prompt id': id.slice(0, 6),
        raw: raw.slice(0, 100) + (raw.length > 100 ? '...' : ''),
        evals: evalCount,
        'recent eval': recentEvalId,
      }));

      const columnWidths = {
        'prompt id': 12,
        raw: 30,
        evals: 8,
        'recent eval': EVAL_ID_COLUMN_WIDTH,
      };

      logger.info(wrapTable(tableData, columnWidths) as string);
      printBorder();
      printResourceHint('prompt');
      printResourceHint('eval');
    },
  );

  resource('datasets', 'dataset', 'Number of recent evaluations to search').action(
    async (cmdObj: ListOptions) => {
      setupEnv(cmdObj.envPath);

      const datasets = (await getTestCases(Number(cmdObj.n) || undefined)).sort((a, b) =>
        b.recentEvalId.localeCompare(a.recentEvalId),
      );

      if (cmdObj.idsOnly) {
        datasets.forEach((dataset) => logger.info(dataset.id));
        return;
      }

      const records = datasets.map(({ id, prompts, count, recentEvalId }) => ({
        id,
        bestPromptId:
          [...prompts].sort(
            (a, b) => (b.prompt.metrics?.score || 0) - (a.prompt.metrics?.score || 0),
          )[0]?.id ?? null,
        evalCount: count,
        promptIds: prompts.map((prompt) => prompt.id),
        recentEvalId,
      }));
      if (cmdObj.json) {
        return writeJson(records);
      }

      const tableData = records.map(({ id, bestPromptId, evalCount, promptIds, recentEvalId }) => ({
        'dataset id': id.slice(0, 6),
        'best prompt': bestPromptId?.slice(0, 6) || 'N/A',
        evals: evalCount,
        prompts: promptIds.length,
        'recent eval': recentEvalId,
      }));

      const columnWidths = {
        'dataset id': 12,
        'best prompt': 15,
        evals: 8,
        prompts: 10,
        'recent eval': EVAL_ID_COLUMN_WIDTH,
      };

      logger.info(wrapTable(tableData, columnWidths) as string);
      printBorder();
      printResourceHint('dataset');
      printResourceHint('prompt');
      printResourceHint('eval');
    },
  );
}
