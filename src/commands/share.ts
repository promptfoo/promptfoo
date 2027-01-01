import { AbortPromptError, ExitPromptError } from '@inquirer/core';
import chalk from 'chalk';
import { cloudConfig } from '../globalConfig/cloud';
import logger from '../logger';
import Eval from '../models/eval';
import ModelAudit from '../models/modelAudit';
import { confirmOverwrite, ensureShareLogin } from '../node/hostedShare';
import { notCloudEnabledShareInstructions } from '../node/shareInstructions';
import {
  createShareableModelAuditUrl,
  createShareableUrl,
  getShareableModelAuditUrl,
  getShareableUrl,
  hasEvalBeenShared,
  hasModelAuditBeenShared,
  isModelAuditSharingEnabled,
  isSharingEnabled,
} from '../share';
import { loadDefaultConfig } from '../util/config/default';
import type { Command } from 'commander';

// Preserve the established command-module import while the implementation lives in the node layer.
export { notCloudEnabledShareInstructions };

export async function prepareSavedShare(record: Eval | ModelAudit, allowBrowser = false) {
  const evaluation = record instanceof Eval ? record : undefined;
  const { defaultConfig } = await loadDefaultConfig();
  // Validate both destinations before replacing anything. A boolean is not a destination.
  await ensureShareLogin(evaluation, defaultConfig, allowBrowser);
  if (!evaluation) {
    return isModelAuditSharingEnabled();
  }
  const { sharing } = defaultConfig;
  if (sharing && typeof sharing === 'object') {
    evaluation.config.sharing = sharing;
  }
  return isSharingEnabled(evaluation);
}

// Cloud preserves local IDs. Self-hosted shares receive a fresh server ID.
export async function getExistingShareUrl(record: Eval | ModelAudit, showAuth: boolean) {
  if (!cloudConfig.isEnabled()) {
    return;
  }
  if (record instanceof Eval) {
    if (await hasEvalBeenShared(record)) {
      return getShareableUrl(record, record.id, showAuth);
    }
  } else if (await hasModelAuditBeenShared(record)) {
    return getShareableModelAuditUrl(record, record.id, showAuth);
  }
}

async function findShareRecord(id?: string) {
  if (id) {
    const scan = id.startsWith('scan-');
    const record = scan ? await ModelAudit.findById(id) : await Eval.findById(id);
    if (!record) {
      throw new Error(`Could not find ${scan ? 'model audit' : 'eval'} with ID ${chalk.bold(id)}.`);
    }
    return record;
  }
  const [evaluation, audit] = await Promise.all([Eval.latest(), ModelAudit.latest()]);
  if (evaluation && (!audit || evaluation.createdAt > audit.createdAt)) {
    // `promptfoo online watch` keeps recording private agent turns as the latest eval.
    if (evaluation.config.metadata?.online) {
      throw new Error(
        `The most recent eval, ${chalk.bold(evaluation.id)}, holds agent turns graded by \`promptfoo online watch\`, which are only shared on request. To share it, run \`promptfoo share ${evaluation.id}\`.`,
      );
    }
    return evaluation;
  }
  if (audit) {
    return audit;
  }
  throw new Error(
    'Could not load results. Do you need to run `promptfoo eval` or `promptfoo scan-model` first?',
  );
}

type ShareOptions = { showAuth: boolean; browserLogin: boolean };

export function shareCommand(program: Command) {
  program
    .command('share [id]')
    .description(
      'Create a shareable URL of an eval or a model audit (defaults to most recent)' + '\n\n',
    )
    .option(
      '--show-auth',
      'Show username/password authentication information in the URL if exists',
      false,
    )
    .option(
      '--browser-login',
      'Request browser sign-in on promptfoo.openai.com if needed (requires a compatible welcome page)',
      false,
    )
    // NOTE: Added in 0.109.1 after migrating sharing to promptfoo.app in 0.108.0
    .option(
      '-y, --yes',
      'Flag does nothing (maintained for backwards compatibility only - shares are now private by default)',
      false,
    )
    .action(async (id: string | undefined, { showAuth, browserLogin }: ShareOptions) => {
      try {
        const record = await findShareRecord(id);
        const isEval = record instanceof Eval;
        logger.info(`Sharing ${isEval ? 'eval' : 'model audit'} ${record.id}`);
        if (isEval && !record.prompts.length) {
          throw new Error(
            `Eval ${chalk.bold(record.id)} cannot be shared. Check that it completed successfully and try again.`,
          );
        }
        if (!(await prepareSavedShare(record, browserLogin))) {
          notCloudEnabledShareInstructions();
          process.exitCode = 1;
          return;
        }
        const existing = await getExistingShareUrl(record, showAuth);
        if (existing && !(await confirmOverwrite(existing))) {
          return;
        }
        const url = isEval
          ? await createShareableUrl(record, { showAuth })
          : await createShareableModelAuditUrl(record, showAuth);
        if (!url) {
          throw new Error(
            `Failed to create shareable URL for ${isEval ? 'eval' : 'model audit'} ${record.id}`,
          );
        }
        logger.info(
          `View ${isEval ? 'results' : 'ModelAudit Scan Results'}: ${chalk.greenBright.bold(url)}`,
        );
      } catch (error) {
        if (error instanceof AbortPromptError || error instanceof ExitPromptError) {
          return;
        }
        logger.error(error instanceof Error ? error.message : 'Sharing failed.');
        process.exitCode = 1;
      }
    });
}
