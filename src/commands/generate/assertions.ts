import fs from 'fs/promises';

import chalk from 'chalk';
import { InvalidArgumentError } from 'commander';
import * as yaml from 'js-yaml';
import { synthesizeFromTestSuite } from '../../assertions/synthesis';
import { disableCache } from '../../cache';
import logger from '../../logger';
import telemetry from '../../telemetry';
import { type TestSuite, type UnifiedConfig } from '../../types/index';
import { resolveConfigs } from '../../util/config/load';
import { printBorder, setupEnv } from '../../util/index';
import { promptfooCommand } from '../../util/promptfooCommand';
import { updateConfig } from './updateConfig';
import type { Command } from 'commander';

interface DatasetGenerateOptions {
  cache: boolean;
  config?: string;
  envFile?: string;
  instructions?: string;
  numAssertions?: string;
  output?: string;
  provider?: string;
  write: boolean;
  defaultConfig: Partial<UnifiedConfig>;
  defaultConfigPath: string | undefined;
  type: 'pi' | 'g-eval' | 'llm-rubric';
}

export async function doGenerateAssertions(options: DatasetGenerateOptions): Promise<void> {
  setupEnv(options.envFile);
  if (!options.cache) {
    logger.info('Cache is disabled.');
    disableCache();
  }

  let testSuite: TestSuite;
  const configPath = options.config || options.defaultConfigPath;
  if (configPath) {
    const resolved = await resolveConfigs(
      {
        config: [configPath],
      },
      options.defaultConfig,
      'AssertionGeneration',
    );
    testSuite = resolved.testSuite;
  } else {
    throw new Error(
      `Could not find a config file. Pass --config path/to/promptfooconfig.yaml or run "${promptfooCommand(
        'init',
      )}" to create one.`,
    );
  }

  const startTime = Date.now();
  telemetry.record('command_used', {
    name: 'generate_assertions - started',
    numPrompts: testSuite.prompts.length,
    numTestsExisting: (testSuite.tests || []).length,
  });

  const results = await synthesizeFromTestSuite(testSuite, {
    instructions: options.instructions,
    numQuestions: Number.parseInt(options.numAssertions || '5', 10),
    provider: options.provider,
    type: options.type,
  });
  const configAddition = {
    assert: results,
  };
  const yamlString = yaml.dump(configAddition);
  if (options.output) {
    if (options.output.endsWith('.yaml')) {
      await fs.writeFile(options.output, yamlString);
    } else {
      throw new Error(`Unsupported output file type: ${options.output}`);
    }
    printBorder();
    logger.info(`Wrote ${results.length} new assertions to ${options.output}`);
    printBorder();
  } else {
    printBorder();
    logger.info('New assertions');
    printBorder();
    logger.info(yamlString);
  }

  printBorder();
  if (options.write && configPath) {
    try {
      await updateConfig<Partial<UnifiedConfig>>(configPath, (config) => {
        const defaults = config.defaultTest;
        if (typeof defaults === 'string' || (defaults && '$ref' in defaults && !defaults.assert)) {
          throw new Error(
            'Cannot append assertions to a referenced defaultTest. Run without --write and update the referenced test.',
          );
        }
        config.defaultTest = { ...defaults, assert: [...(defaults?.assert ?? []), ...results] };
      });
    } catch (error) {
      logger.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
      return;
    }
    logger.info(`Wrote ${results.length} new assertions to ${configPath}`);
    const runCommand = promptfooCommand('eval');
    logger.info(chalk.green(`Run ${chalk.bold(runCommand)} to run the generated assertions`));
  } else {
    logger.info(
      `Copy the above assertions or run ${chalk.greenBright(
        'promptfoo generate assertions --write',
      )} to write directly to the config`,
    );
  }

  telemetry.record('command_used', {
    duration: Math.round((Date.now() - startTime) / 1000),
    name: 'generate_assertions',
    numPrompts: testSuite.prompts.length,
    numTestsExisting: (testSuite.tests || []).length,
    numAssertionsGenerated: results.length,
    provider: options.provider || 'default',
  });
}

function validateAssertionType(value: string, _previous: string) {
  const allowedStrings = ['pi', 'g-eval', 'llm-rubric'];
  if (!allowedStrings.includes(value)) {
    throw new InvalidArgumentError(`Option --type must be one of: ${allowedStrings.join(', ')}.`);
  }
  return value;
}

export function generateAssertionsCommand(
  program: Command,
  defaultConfig: Partial<UnifiedConfig>,
  defaultConfigPath: string | undefined,
) {
  program
    .command('assertions')
    .description('Generate additional subjective/objective assertions')
    .option(
      '-t, --type [type]',
      'The type of natural language assertion to generate (pi, g-eval, or llm-rubric)',
      validateAssertionType,
      'pi',
    )
    .option(
      '-c, --config [path]',
      'Path to configuration file. Defaults to promptfooconfig.yaml. Requires at least 1 prompt to be defined.',
    )
    .option('-o, --output [path]', 'Path to output file. Supports YAML output')
    .option('-w, --write', 'Write results to promptfoo configuration file')
    .option('--numAssertions <amount>', 'Number of assertions to generate')
    .option(
      '--provider <provider>',
      `Provider to use for generating assertions. Defaults to the default grading provider.`,
    )
    .option(
      '-i, --instructions [instructions]',
      'Additional instructions to follow while generating assertions',
    )
    .option('--no-cache', 'Do not read or write results to disk cache', false)
    .action((opts) => doGenerateAssertions({ ...opts, defaultConfig, defaultConfigPath }));
}
