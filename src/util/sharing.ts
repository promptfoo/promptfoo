import { getEnvBool } from '../envars';
import { cloudConfig } from '../globalConfig/cloud';

/**
 * Options for determining whether results should be shared to cloud.
 */
export interface ShouldShareOptions {
  /** CLI --share flag value (true = --share, false = --no-share, undefined = not specified) */
  cliShare?: boolean;
  /** CLI --no-share flag value (explicit disable) */
  cliNoShare?: boolean;
  /** Config file commandLineOptions.share */
  configShare?: unknown;
  /** Config file sharing setting */
  configSharing?: unknown;
  allowAutoShare?: boolean;
}

/**
 * Determines whether results should be shared to cloud.
 *
 * This is the single source of truth for sharing logic, used by both
 * the eval and retry commands to ensure consistent behavior.
 *
 * Precedence (highest to lowest):
 * 1. Explicit disable (CLI --no-share or PROMPTFOO_DISABLE_SHARING env var)
 * 2. Explicit enable (CLI --share)
 * 3. Config file commandLineOptions.share
 * 4. Config file sharing setting
 * 5. Default: auto-share when cloud is enabled and sharing is not explicitly disabled
 *    (undefined means pre-migration user who hasn't re-authenticated, preserves old behavior)
 *
 * @param opts - Options containing CLI flags and config values
 * @returns true if results should be shared, false otherwise
 */
export function shouldShareResults(opts: ShouldShareOptions): boolean {
  if (opts.cliNoShare || opts.cliShare === false || getEnvBool('PROMPTFOO_DISABLE_SHARING')) {
    return false;
  }
  if (opts.cliShare || opts.configShare !== undefined || opts.configSharing !== undefined) {
    return (
      opts.cliShare === true ||
      Boolean(opts.configShare !== undefined ? opts.configShare : opts.configSharing)
    );
  }
  return (
    opts.allowAutoShare !== false && cloudConfig.isEnabled() && cloudConfig.getSharing() !== false
  );
}
