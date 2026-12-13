import fs from 'node:fs/promises';

import chalk from 'chalk';
import { InvalidArgumentError } from 'commander';
import * as yaml from 'js-yaml';
import { synthesize as synthesizeAssertions } from '../assertions/synthesis';
import { disableCache } from '../cache';
import { serializeObjectArrayAsCSV } from '../csv';
import logger from '../logger';
import telemetry from '../telemetry';
import { synthesize as synthesizeDataset } from '../testCase/synthesis';
import { resolveConfigs } from '../util/config/load';
import { printBorder, setupEnv } from '../util/index';
import { promptfooCommand } from '../util/promptfooCommand';
import { loadYaml } from '../util/yamlLoad';
import type { Command } from 'commander';

import type { TestSuite, UnifiedConfig } from '../types/index';

type GenerateOptions = {
  cache: boolean;
  config?: string;
  envFile?: string | string[];
  instructions?: string;
  output?: string;
  provider?: string;
  write: boolean;
} & (
  | { command: 'dataset'; numPersonas: string; numTestCasesPerPersona: string }
  | { command: 'assertions'; numAssertions?: string; type: 'pi' | 'g-eval' | 'llm-rubric' }
);

async function synthesize(testSuite: TestSuite, options: GenerateOptions) {
  const input = {
    prompts: testSuite.prompts.map((prompt) => prompt.raw),
    tests: testSuite.tests || [],
    instructions: options.instructions,
    provider: options.provider,
  };
  if (options.command === 'dataset') {
    const results = await synthesizeDataset({
      ...input,
      numPersonas: Number.parseInt(options.numPersonas, 10),
      numTestCasesPerPersona: Number.parseInt(options.numTestCasesPerPersona, 10),
    });
    return { results, addition: { tests: results.map((vars) => ({ vars })) } };
  }

  const results = await synthesizeAssertions({
    ...input,
    numQuestions: Number.parseInt(options.numAssertions || '5', 10),
    type: options.type,
  });
  return { results, addition: { assert: results } };
}

async function generate(
  options: GenerateOptions,
  defaultConfig: Partial<UnifiedConfig>,
  defaultConfigPath: string | undefined,
) {
  setupEnv(options.envFile);
  if (!options.cache) {
    logger.info('Cache is disabled.');
    disableCache();
  }

  const configPath = options.config || defaultConfigPath;
  if (!configPath) {
    throw new Error(
      `Could not find a config file. Pass --config path/to/promptfooconfig.yaml or run "${promptfooCommand(
        'init',
      )}" to create one.`,
    );
  }
  const { testSuite } = await resolveConfigs(
    { config: [configPath] },
    defaultConfig,
    options.command === 'dataset' ? 'DatasetGeneration' : 'AssertionGeneration',
  );

  const startTime = Date.now();
  const name = `generate_${options.command}`;
  const counts = {
    numPrompts: testSuite.prompts.length,
    numTestsExisting: (testSuite.tests || []).length,
  };
  telemetry.record('command_used', { name: `${name} - started`, ...counts });

  const { results, addition } = await synthesize(testSuite, options);
  const yamlString = yaml.dump(addition);
  if (options.output) {
    if (addition.tests && options.output.endsWith('.csv')) {
      await fs.writeFile(options.output, serializeObjectArrayAsCSV(results));
    } else if (options.output.endsWith('.yaml')) {
      await fs.writeFile(options.output, yamlString);
    } else {
      throw new Error(`Unsupported output file type: ${options.output}`);
    }
    printBorder();
    const label = addition.tests ? 'test cases' : 'assertions';
    logger.info(`Wrote ${results.length} new ${label} to ${options.output}`);
    printBorder();
  } else {
    printBorder();
    logger.info('New test Cases');
    printBorder();
    logger.info(yamlString);
  }

  printBorder();
  if (options.write) {
    const config = loadYaml(await fs.readFile(configPath, 'utf8')) as Partial<UnifiedConfig>;
    if (addition.tests) {
      const existing = config.tests || [];
      config.tests = [...(Array.isArray(existing) ? existing : [existing]), ...addition.tests];
    } else {
      const existing = typeof config.defaultTest === 'object' ? config.defaultTest : {};
      config.defaultTest = {
        ...existing,
        assert: [...(existing?.assert || []), ...addition.assert],
      };
    }
    await fs.writeFile(configPath, yaml.dump(config));
    logger.info(`Wrote ${results.length} new test cases to ${configPath}`);
    const runCommand = promptfooCommand('eval');
    const label = addition.tests ? 'tests' : 'assertions';
    logger.info(chalk.green(`Run ${chalk.bold(runCommand)} to run the generated ${label}`));
  } else {
    logger.info(
      `Copy the above test cases or run ${chalk.greenBright(
        `promptfoo generate ${options.command} --write`,
      )} to write directly to the config`,
    );
  }

  telemetry.record('command_used', {
    duration: Math.round((Date.now() - startTime) / 1000),
    name,
    ...counts,
    [addition.tests ? 'numTestsGenerated' : 'numAssertionsGenerated']: results.length,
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

export function registerGenerateCommands(
  program: Command,
  defaultConfig: Partial<UnifiedConfig>,
  defaultConfigPath: string | undefined,
) {
  program
    .command('dataset')
    .description('Generate test cases')
    .option(
      '-i, --instructions [instructions]',
      'Additional instructions to follow while generating test cases',
    )
    .option('-c, --config [path]', 'Path to configuration file. Defaults to promptfooconfig.yaml')
    .option('-o, --output [path]', 'Path to output file. Supports CSV and YAML output.')
    .option('-w, --write', 'Write results to promptfoo configuration file')
    .option(
      '--provider <provider>',
      `Provider to use for generating adversarial tests. Defaults to the default grading provider.`,
    )
    .option('--numPersonas <number>', 'Number of personas to generate', '5')
    .option('--numTestCasesPerPersona <number>', 'Number of test cases per persona', '3')
    .option('--no-cache', 'Do not read or write results to disk cache', false)
    .option('--env-file, --env-path <path>', 'Path to .env file')
    .action((opts) => generate({ ...opts, command: 'dataset' }, defaultConfig, defaultConfigPath));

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
    .action((opts) =>
      generate({ ...opts, command: 'assertions' }, defaultConfig, defaultConfigPath),
    );
}
