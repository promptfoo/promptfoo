import fs from 'node:fs/promises';

import chalk from 'chalk';
import { InvalidArgumentError, Option } from 'commander';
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
  envPath?: string | string[];
  instructions?: string;
  output?: string;
  provider?: string;
  write: boolean;
} & (
  | { command: 'dataset'; numPersonas: number; numTestCasesPerPersona: number }
  | { command: 'assertions'; numAssertions: number; type: 'pi' | 'g-eval' | 'llm-rubric' }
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
      numPersonas: options.numPersonas,
      numTestCasesPerPersona: options.numTestCasesPerPersona,
    });
    return { results, addition: { tests: results.map((vars) => ({ vars })) } };
  }

  const results = await synthesizeAssertions({
    ...input,
    numQuestions: options.numAssertions,
    type: options.type,
  });
  return { results, addition: { assert: results } };
}

async function prepareOutput(options: GenerateOptions, configPath: string) {
  const csv = options.command === 'dataset' && options.output?.endsWith('.csv');
  if (options.output) {
    if (!csv && !/\.ya?ml$/.test(options.output)) {
      throw new Error(`Unsupported output file type: ${options.output}`);
    }
    const destination = await fs.stat(options.output).catch(() => undefined);
    if (destination) {
      const source = await fs.stat(configPath);
      if (destination.dev === source.dev && destination.ino === source.ino) {
        throw new Error('Use --write to append to the config, or choose a separate --output file.');
      }
    }
  }
  if (options.write && !/\.(ya?ml|json)$/.test(configPath)) {
    throw new Error('--write requires a YAML or JSON config. Use --output instead.');
  }
  const source = options.write ? await fs.readFile(configPath, 'utf8') : undefined;
  const config = source === undefined ? undefined : (loadYaml(source) as Partial<UnifiedConfig>);
  if (options.command === 'assertions' && typeof config?.defaultTest === 'string') {
    throw new Error('Use --output to preserve the external defaultTest.');
  }

  return { config, csv, source };
}

async function generate(
  options: GenerateOptions,
  defaultConfig: Partial<UnifiedConfig>,
  defaultConfigPath: string | undefined,
) {
  setupEnv(options.envPath);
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
  const { config, csv, source } = await prepareOutput(options, configPath);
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
  const label = addition.tests ? 'test cases' : 'assertions';
  const written = `Wrote new ${label} (${results.length})`;
  const yamlString = yaml.dump(addition);
  if (options.output) {
    await fs.writeFile(options.output, csv ? serializeObjectArrayAsCSV(results) : yamlString);
    printBorder();
    logger.info(`${written} to ${options.output}`);
    printBorder();
  } else {
    printBorder();
    logger.info(`New ${label}`);
    printBorder();
    logger.info(yamlString);
  }

  printBorder();
  if (config) {
    if ((await fs.readFile(configPath, 'utf8')) !== source) {
      throw new Error('Config changed during generation. The new results were not appended.');
    }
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
    await fs.writeFile(
      configPath,
      configPath.endsWith('.json') ? JSON.stringify(config, null, 2) + '\n' : yaml.dump(config),
    );
    logger.info(`${written} to ${configPath}`);
    const runCommand = promptfooCommand('eval');
    logger.info(chalk.green(`Run ${chalk.bold(runCommand)} to run the generated ${label}`));
  } else {
    logger.info(
      `Copy the above ${label} or run ${chalk.greenBright(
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

function positiveCount(value: string) {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count <= 0) {
    throw new InvalidArgumentError('Expected a positive integer.');
  }
  return count;
}

export function registerGenerateCommands(
  program: Command,
  defaultConfig: Partial<UnifiedConfig>,
  defaultConfigPath: string | undefined,
) {
  function register(command: GenerateOptions['command']) {
    return program
      .command(command)
      .option('-c, --config <path>', 'Path to configuration file. Defaults to promptfooconfig.yaml')
      .option('-i, --instructions <text>', 'Additional instructions for generation')
      .option('-w, --write', 'Append results to the promptfoo configuration file')
      .option(
        '--provider <provider>',
        'Provider to use for generation. Defaults to the default grading provider.',
      )
      .option('--no-cache', 'Do not read or write results to disk cache')
      .option('--env-file, --env-path <path>', 'Path to .env file')
      .action((opts) => generate({ ...opts, command }, defaultConfig, defaultConfigPath));
  }

  register('dataset')
    .description('Generate test cases')
    .option('-o, --output <path>', 'Path to output file. Supports CSV and YAML output.')
    .option('--numPersonas <number>', 'Number of personas to generate', positiveCount, 5)
    .option(
      '--numTestCasesPerPersona <number>',
      'Number of test cases per persona',
      positiveCount,
      3,
    );

  register('assertions')
    .description('Generate additional subjective/objective assertions')
    .addOption(
      new Option('-t, --type <type>', 'Natural language assertion type')
        .choices(['pi', 'g-eval', 'llm-rubric'])
        .default('pi'),
    )
    .option('-o, --output <path>', 'Path to output file. Supports YAML output.')
    .option('--numAssertions <number>', 'Number of assertions to generate', positiveCount, 5);
}
