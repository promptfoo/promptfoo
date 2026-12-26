import input from '@inquirer/input';
import chalk from 'chalk';
import { z } from 'zod';
import { TERMINAL_MAX_WIDTH } from '../constants';
import { getEnvString, isCI } from '../envars';
import logger from '../logger';
import { EmailValidationStatus, NO_EMAIL_STATUS, type UserEmailStatus } from '../types/email';
import { fetchWithTimeout } from '../util/fetch/index';
import { cloudConfig } from './cloud';
import { readGlobalConfig, writeGlobalConfigPartial } from './globalConfig';

import type { GlobalConfig } from '../configTypes';

const CI_PLACEHOLDER_EMAIL = 'ci-placeholder@promptfoo.dev';

export type AuthMethod = 'api-key' | 'email' | 'none';

export interface UserAuthInfo {
  email: string | null;
  isLoggedIntoCloud: boolean;
  authMethod: AuthMethod;
}

export type EmailValidationFailureReason =
  | 'prompt_cancelled'
  | 'exceeded_limit'
  | 'email_verification_required';

export class EmailValidationError extends Error {
  constructor(
    public readonly reason: EmailValidationFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'EmailValidationError';
  }
}

function failEmailValidation(reason: EmailValidationFailureReason, message: string): never {
  throw new EmailValidationError(reason, message);
}

export function getUserAuthInfo(): UserAuthInfo {
  const globalConfig = readGlobalConfig();
  const email = globalConfig?.account?.email || null;
  const isLoggedIntoCloud = !!(globalConfig?.cloud?.apiKey || process.env.PROMPTFOO_API_KEY);

  return {
    email,
    isLoggedIntoCloud,
    authMethod: isLoggedIntoCloud ? 'api-key' : email ? 'email' : 'none',
  };
}

export function getUserId(): string {
  // readGlobalConfig creates and persists the ID if the profile lacks one.
  return readGlobalConfig().id!;
}

export function getUserEmail(): string | null {
  const globalConfig = readGlobalConfig();
  return globalConfig?.account?.email || null;
}

function updateAccount(fields: NonNullable<GlobalConfig['account']>) {
  const account = readGlobalConfig().account ?? {};
  if ('email' in fields && fields.email !== account.email) {
    delete account.emailValidated;
    delete account.emailNeedsValidation;
    account.email = fields.email;
  }
  Object.assign(account, fields);
  writeGlobalConfigPartial({ account });
}

export function setUserEmail(email: string) {
  updateAccount({ email });
}

export function clearUserEmail() {
  updateAccount({ email: undefined });
}

export function getUserEmailValidated(): boolean {
  return readGlobalConfig()?.account?.emailValidated || false;
}

export function getAuthor(override?: string | null): string | null {
  const { email: userEmail, isLoggedIntoCloud: loggedIn } = getUserAuthInfo();
  const envAuthor = getEnvString('PROMPTFOO_AUTHOR');
  if (loggedIn && userEmail) {
    if (override && override !== userEmail) {
      // Don't log the full emails — the rest of the codebase treats them as PII.
      logger.debug('[Author] Ignoring author override because cloud identity takes precedence');
    }
    return userEmail;
  }
  return override || userEmail || envAuthor || null;
}

export function isLoggedIntoCloud(): boolean {
  // Check if user has authenticated with Promptfoo Cloud
  // This supports both interactive (email-based) and non-interactive (API key) authentication
  // CI environments can authenticate via API keys, so we no longer exclude CI
  return getUserAuthInfo().isLoggedIntoCloud;
}

/**
 * Get the authentication method used for cloud access
 * @returns 'api-key' | 'email' | 'none'
 */
export function getAuthMethod(): 'api-key' | 'email' | 'none' {
  return getUserAuthInfo().authMethod;
}

interface EmailStatusResult {
  status: UserEmailStatus;
  message?: string;
  email?: string;
  hasEmail: boolean;
}

function isRejectedEmail(status: UserEmailStatus): boolean {
  return (
    status === EmailValidationStatus.RISKY_EMAIL ||
    status === EmailValidationStatus.DISPOSABLE_EMAIL
  );
}

/**
 * Shared function to check email status with the promptfoo API
 * Used by both CLI and server routes
 */
export async function checkEmailStatus(options?: {
  validate?: boolean;
}): Promise<EmailStatusResult> {
  const { default: telemetry } = await import('../telemetry');
  const ciMode = isCI();
  const userEmail = ciMode ? CI_PLACEHOLDER_EMAIL : getUserEmail();

  if (!userEmail) {
    return {
      status: NO_EMAIL_STATUS,
      hasEmail: false,
      message: 'Redteam evals require email verification. Please enter your work email:',
    };
  }

  if (ciMode) {
    // CI uses a synthetic placeholder to avoid interactive prompts. Treat it as
    // already validated so test runs do not depend on live account state.
    return {
      status: EmailValidationStatus.OK,
      hasEmail: true,
      email: userEmail,
    };
  }

  try {
    const validateParam = options?.validate ? '&validate=true' : '';
    // Use longer timeout when validation is requested
    const timeout = options?.validate ? 3000 : 500;

    // Log when we're validating the email since it can take a sec
    if (options?.validate) {
      logger.info(`Checking email...`);
    }

    const host = cloudConfig.isEnabled()
      ? cloudConfig.getApiHost()
      : getEnvString('PROMPTFOO_CLOUD_API_URL', 'https://api.promptfoo.app')?.replace(/\/+$/, '');

    const resp = await fetchWithTimeout(
      `${host}/api/users/status?email=${encodeURIComponent(userEmail)}${validateParam}`,
      undefined,
      timeout,
    );
    const data = (await resp.json()) as {
      status: EmailValidationStatus;
      message?: string;
      error?: string;
    };

    if (!Object.values(EmailValidationStatus).includes(data.status)) {
      throw new Error('Invalid email status response');
    }
    if (options?.validate && getUserEmail() === userEmail) {
      if (data.status === EmailValidationStatus.EMAIL_VERIFICATION_REQUIRED) {
        updateAccount({ emailValidated: false, emailNeedsValidation: true });
      } else if (isRejectedEmail(data.status)) {
        await telemetry.saveConsent(userEmail, { source: 'filteredInvalidEmail' });
      } else if (resp.ok && data.status === EmailValidationStatus.OK) {
        updateAccount({ emailValidated: true, emailNeedsValidation: false });
        // Track the validated email via telemetry
        await telemetry.saveConsent(userEmail, {
          source: 'promptForEmailValidated',
        });
      }
    }

    return {
      status: data.status,
      message: data.message ?? data.error,
      email: userEmail,
      hasEmail: true,
    };
  } catch (e) {
    logger.debug(`Failed to check user status: ${e}`);
    // If we can't check status, assume it's OK but log the issue
    return {
      status: EmailValidationStatus.OK,
      message: 'Unable to verify email status, but proceeding',
      email: userEmail,
      hasEmail: true,
    };
  }
}

async function promptForEmailIfNeeded(): Promise<boolean> {
  const { default: telemetry } = await import('../telemetry');
  const account = readGlobalConfig().account;
  if (account?.email) {
    return !!account.emailNeedsValidation && !account.emailValidated;
  }

  let email: string;
  await telemetry.record('feature_used', {
    feature: 'promptForEmailUnverified',
  });

  // Display a styled prompt box
  const border = '─'.repeat(TERMINAL_MAX_WIDTH);
  logger.info('');
  logger.info(chalk.cyan(border));
  logger.info(chalk.cyan.bold('  Email Verification Required'));
  logger.info(chalk.cyan(border));
  logger.info('');
  logger.info('  Red team scans require email verification to continue.');
  logger.info('');

  const emailSchema = z.email();
  try {
    email = await input({
      message: chalk.bold('Work email:'),
      validate: (input: string) => {
        const result = emailSchema.safeParse(input);
        return result.success || result.error.issues[0].message;
      },
    });
  } catch (error) {
    const err = error as Error;
    if (err?.name === 'AbortPromptError' || err?.name === 'ExitPromptError') {
      failEmailValidation('prompt_cancelled', 'Email prompt cancelled.');
    }
    // Unknown error: rethrow
    logger.error(`failed to prompt for email: ${err}`);
    throw err;
  }
  updateAccount({ email, emailNeedsValidation: true, emailValidated: false });
  await telemetry.record('feature_used', {
    feature: 'userCompletedPromptForEmailUnverified',
  });
  return true;
}

/** Retry rejected addresses here. Callers handle recoverable errors at the process boundary. */
export async function ensureEmailForRemoteGeneration(): Promise<void> {
  if (isCI()) {
    return;
  }
  while (true) {
    const validate = await promptForEmailIfNeeded();
    const result = await checkEmailStatus({ validate });
    if (result.email !== getUserEmail()) {
      continue;
    }
    if (isRejectedEmail(result.status)) {
      logger.error('Please use a valid work email.');
      setUserEmail('');
      continue;
    }

    if (result.status === EmailValidationStatus.EXCEEDED_LIMIT) {
      const message =
        'You have exceeded the maximum cloud inference limit. Please contact inquiries@promptfoo.dev to upgrade your account.';
      logger.error(message);
      failEmailValidation('exceeded_limit', message);
    } else if (result.status === EmailValidationStatus.EMAIL_VERIFICATION_REQUIRED) {
      if (!validate) {
        updateAccount({ emailNeedsValidation: true, emailValidated: false });
      }
      const message =
        result.message ||
        'Your email address is not verified. Check your inbox for a verification link, then rerun the command.';
      logger.error(message, {
        status: result.status,
        hasEmail: result.hasEmail,
      });
      failEmailValidation('email_verification_required', message);
    } else if (result.status === EmailValidationStatus.SHOW_USAGE_WARNING && result.message) {
      const border = '='.repeat(TERMINAL_MAX_WIDTH);
      logger.info(chalk.yellow(border));
      logger.warn(chalk.yellow(result.message));
      logger.info(chalk.yellow(border));
    }

    return;
  }
}
