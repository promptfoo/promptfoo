import confirm from '@inquirer/confirm';
import { AbortPromptError, ExitPromptError } from '@inquirer/core';
import chalk from 'chalk';
import { isNonInteractive } from '../envars';
import { cloudConfig } from '../globalConfig/cloud';
import logger from '../logger';
import Eval from '../models/eval';
import ModelAudit from '../models/modelAudit';
import { ensureShareLogin } from '../node/hostedShare';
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

export async function prepareSavedShare(evaluation: Eval, allowBrowser = false) {
  const { defaultConfig } = await loadDefaultConfig();
  // Validate both destinations before replacing anything. A boolean is not a destination.
  await ensureShareLogin(evaluation, defaultConfig, allowBrowser);
  const { sharing } = defaultConfig;
  if (sharing && typeof sharing === 'object') {
    evaluation.config.sharing = sharing;
  }
  return isSharingEnabled(evaluation);
}

export async function createAndDisplayShareableUrl(
  evalRecord: Eval,
  showAuth: boolean,
): Promise<string | null> {
  const url = await createShareableUrl(evalRecord, { showAuth });

  if (url) {
    logger.info(`View results: ${chalk.greenBright.bold(url)}`);
  } else {
    logger.error(`Failed to create shareable URL for eval ${evalRecord.id}`);
    process.exitCode = 1;
  }
  return url;
}

export async function createAndDisplayShareableModelAuditUrl(
  auditRecord: ModelAudit,
  showAuth: boolean,
): Promise<string | null> {
  const url = await createShareableModelAuditUrl(auditRecord, showAuth);

  if (url) {
    logger.info(`View ModelAudit Scan Results: ${chalk.greenBright.bold(url)}`);
  } else {
    logger.error(`Failed to create shareable URL for model audit ${auditRecord.id}`);
    process.exitCode = 1;
  }
  return url;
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
  } else {
    await ensureShareLogin();
    if (await hasModelAuditBeenShared(record)) {
      return getShareableModelAuditUrl(record, record.id, showAuth);
    }
  }
}

async function confirmOverwrite(url: string) {
  const existing = `Already shared at ${chalk.cyan(url)}`;
  if (isNonInteractive()) {
    logger.info(existing);
    return false;
  }
  return confirm({
    message: `${existing}\nRe-share and overwrite existing data?`,
    default: false,
  });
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
    return evaluation;
  }
  if (audit) {
    return audit;
  }
  throw new Error(
    'Could not load results. Do you need to run `promptfoo eval` or `promptfoo scan-model` first?',
  );
}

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
    // NOTE: Added in 0.109.1 after migrating sharing to promptfoo.app in 0.108.0
    .option(
      '-y, --yes',
      'Flag does nothing (maintained for backwards compatibility only - shares are now private by default)',
      false,
    )
    .action(async (id: string | undefined, { showAuth }: { showAuth: boolean }) => {
      try {
        const record = await findShareRecord(id);
        const isEval = record instanceof Eval;
        logger.info(`Sharing ${isEval ? 'eval' : 'model audit'} ${record.id}`);
        if (isEval && !record.prompts.length) {
          throw new Error(
            `Eval ${chalk.bold(record.id)} cannot be shared. Check that it completed successfully and try again.`,
          );
        }
        const enabled = isEval
          ? await prepareSavedShare(record, true)
          : isModelAuditSharingEnabled();
        if (!enabled) {
          notCloudEnabledShareInstructions();
          process.exitCode = 1;
          return;
        }
        const existing = await getExistingShareUrl(record, showAuth);
        if (existing && !(await confirmOverwrite(existing))) {
          return;
        }
        if (isEval) {
          await createAndDisplayShareableUrl(record, showAuth);
        } else {
          await createAndDisplayShareableModelAuditUrl(record, showAuth);
        }
      } catch (error) {
        if (error instanceof AbortPromptError || error instanceof ExitPromptError) {
          return;
        }
        logger.error(error instanceof Error ? error.message : 'Sharing failed.');
        process.exitCode = 1;
      }
    });
}
