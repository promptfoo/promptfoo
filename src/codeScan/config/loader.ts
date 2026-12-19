/**
 * Configuration Loader
 *
 * Loads and validates configuration from YAML files.
 */

import fs from 'fs';
import path from 'path';

import { ConfigLoadError, validateSeverity } from '../../types/codeScan';
import { loadYaml } from '../../util/yamlLoad';
import { type Config, ConfigSchema } from './schema';

/**
 * Load configuration from a YAML file
 * @param configPath Path to the configuration file
 * @returns Validated configuration object
 * @throws ConfigLoadError if file cannot be read or parsed
 */
export function loadConfig(configPath: string): Config {
  // Check if file exists
  if (!fs.existsSync(configPath)) {
    throw new ConfigLoadError(`Configuration file not found: ${configPath}`);
  }

  // Read file
  let fileContents: string;
  try {
    fileContents = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    throw new ConfigLoadError(
      `Failed to read configuration file: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Parse YAML
  let rawConfig: unknown;
  try {
    rawConfig = loadYaml(fileContents);
  } catch (error) {
    throw new ConfigLoadError(
      `Failed to parse YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Validate against schema
  const result = ConfigSchema.safeParse(rawConfig);
  if (!result.success) {
    const errors = result.error.issues
      .map((err) => `${err.path.join('.')}: ${err.message}`)
      .join(', ');
    throw new ConfigLoadError(`Invalid configuration: ${errors}`);
  }

  const config = result.data;

  // If guidanceFile is specified, read it and populate guidance field
  if (config.guidanceFile) {
    const guidanceFilePath = path.isAbsolute(config.guidanceFile)
      ? config.guidanceFile
      : path.resolve(path.dirname(configPath), config.guidanceFile);

    try {
      config.guidance = fs.readFileSync(guidanceFilePath, 'utf-8');
    } catch (error) {
      throw new ConfigLoadError(
        `Failed to read guidance file "${guidanceFilePath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return config;
}

export interface ScanConfigOptions {
  config?: string;
  diffsOnly?: boolean;
  minSeverity?: string;
  minimumSeverity?: string;
  apiHost?: string;
  guidance?: string;
  guidanceFile?: string;
}

/** Validate the entire file before applying CLI overrides. */
export function loadScanConfig(options: ScanConfigOptions): Config {
  const configPath = options.config;
  const config = configPath ? loadConfig(configPath) : ConfigSchema.parse({});

  if (options.diffsOnly !== undefined) {
    config.diffsOnly = options.diffsOnly;
  }

  if (options.minSeverity || options.minimumSeverity) {
    const cliSeverity = (options.minSeverity || options.minimumSeverity) as string;
    config.minimumSeverity = validateSeverity(cliSeverity);
  }

  if (options.apiHost) {
    config.apiHost = options.apiHost;
  }

  return config;
}

/**
 * Resolve guidance from options or config
 *
 * CLI options take precedence over config file settings
 *
 * @param options - Options that may contain guidance
 * @param config - Configuration that may contain guidance
 * @returns Guidance string or undefined
 * @throws Error if both guidance and guidanceFile are specified
 */
export function resolveGuidance(options: ScanConfigOptions, config: Config): string | undefined {
  // Handle guidance options (mutually exclusive)
  if (options.guidance && options.guidanceFile) {
    throw new Error('Cannot specify both --guidance and --guidance-file options');
  }

  // CLI options take precedence over config
  if (options.guidance) {
    return options.guidance;
  }

  if (options.guidanceFile) {
    const absoluteGuidancePath = path.resolve(options.guidanceFile);
    try {
      return fs.readFileSync(absoluteGuidancePath, 'utf-8');
    } catch (error) {
      throw new Error(
        `Failed to read guidance file: ${absoluteGuidancePath} - ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Config loader already read guidanceFile and populated guidance field
  return config.guidance;
}
