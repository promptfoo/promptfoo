import dedent from 'dedent';
import cliState from '../cliState';
import logger from '../logger';
import { getDefaultProviders } from '../providers/defaults';
import { loadApiProvider } from '../providers/index';
import { retryWithDeduplication, sampleArray, withGenerationProgress } from '../util/generation';
import invariant from '../util/invariant';
import { extractJsonObjects } from '../util/json';
import { extractVariablesFromTemplates } from '../util/templates';
import type { SingleBar } from 'cli-progress';

import type { ApiProvider, TestCase, TestSuite, VarMapping } from '../types/index';

interface SynthesizeOptions {
  instructions?: string;
  numPersonas?: number;
  numTestCasesPerPersona?: number;
  prompts: string[];
  provider?: string;
  tests: TestCase[];
}

export function generatePersonasPrompt(prompts: string[], numPersonas: number): string {
  const promptsString = dedent`<Prompts>
    ${prompts.map((prompt) => `<Prompt>\n${prompt}\n</Prompt>`).join('\n')}
    </Prompts>`;

  return dedent`
    Consider the following prompt${prompts.length > 1 ? 's' : ''} for an LLM application:

    ${promptsString}

    List up to ${numPersonas} user personas that would send ${prompts.length > 1 ? 'these prompts' : 'this prompt'}. Your response should be JSON of the form {personas: string[]}`;
}

export function testCasesPrompt(
  prompts: string[],
  persona: string,
  tests: TestCase[],
  numTestCasesPerPersona: number,
  variables: string[],
  instructions?: string,
): string {
  const promptsString = dedent`
    <Prompts>
    ${prompts
      .map(
        (prompt) => dedent`
      <Prompt>
      ${prompt}
      </Prompt>`,
      )
      .join('\n')}
    </Prompts>`;
  const existingTests = dedent`
    Here are some existing tests:
    ${sampleArray(tests, 100)
      .map((test) => {
        if (!test.vars) {
          return null;
        }
        return dedent`
          <Test>
          ${JSON.stringify(test.vars, null, 2)}
          </Test>`;
      })
      .filter(Boolean)
      .sort()
      .join('\n')}
  `;

  return dedent`
    Consider ${prompts.length > 1 ? 'these prompts' : 'this prompt'}, which contains some {{variables}}:
  ${promptsString}

  This is your persona:
  <Persona>
  ${persona}
  </Persona>

  ${existingTests}

  Fully embody this persona and determine a value for each variable, such that the prompt would be sent by this persona.

  You are a tester, so try to think of ${numTestCasesPerPersona} sets of values that would be interesting or unusual to test.${instructions ? ` ${instructions}` : ''}

  Your response should contain a JSON map of variable names to values, of the form {vars: {${Array.from(
    variables,
  )
    .map((varName) => `${varName}: string`)
    .join(', ')}}[]}`;
}

function parsePersonaItem(item: unknown): string | null {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof item === 'object' && item !== null) {
    const record = item as Record<string, unknown>;
    const val = record.persona ?? record.name ?? record.description;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
  }
  return null;
}

function extractFromList(items: unknown[]): string[] {
  return items.map(parsePersonaItem).filter((p): p is string => p !== null);
}

function extractFromRecord(obj: Record<string, unknown>): string[] {
  const candidates = [
    obj.personas,
    obj.user_personas,
    obj.persona_list,
    obj.personas_list,
    obj.results,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      const extracted = extractFromList(candidate);
      if (extracted.length > 0) {
        return extracted;
      }
    }
  }
  return [];
}

export function extractPersonas(output: string): string[] {
  // Markdown fences are common in otherwise valid JSON responses, including raw arrays.
  const json = output.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1');

  // 1. Try direct JSON parsing
  try {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed)) {
      const fromArray = extractFromList(parsed);
      if (fromArray.length > 0) {
        return fromArray;
      }
    } else if (typeof parsed === 'object' && parsed !== null) {
      const fromObj = extractFromRecord(parsed as Record<string, unknown>);
      if (fromObj.length > 0) {
        return fromObj;
      }
    }
  } catch {
    // Fall back to scanning extracted JSON objects from text/markdown
  }

  // 2. Scan extracted JSON objects
  const respObjects = extractJsonObjects(output);
  for (const respObj of respObjects) {
    if (typeof respObj === 'object' && respObj !== null) {
      const fromObj = extractFromRecord(respObj as Record<string, unknown>);
      if (fromObj.length > 0) {
        return fromObj;
      }
    }
  }

  // 3. Fallback: if respObjects itself is a list of persona objects
  return extractFromList(respObjects);
}

export async function synthesize(options: SynthesizeOptions) {
  if (options.prompts.length < 1) {
    throw new Error('Dataset synthesis requires at least one prompt.');
  }
  return withGenerationProgress((progressBar) => generateTestCases(options, progressBar));
}

// Generated JSON maps can list the same variables in a different order.
// Preserve all user variables and the order of arrays inside them.
function generatedCaseKey(vars: VarMapping): string {
  return JSON.stringify(vars, (_key, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      );
    }
    return value;
  });
}

async function generateTestCases(
  {
    prompts,
    instructions,
    tests,
    numPersonas,
    numTestCasesPerPersona,
    provider,
  }: SynthesizeOptions,
  progressBar?: SingleBar,
) {
  numPersonas = numPersonas || 5;
  numTestCasesPerPersona = numTestCasesPerPersona || 3;

  progressBar?.start(1 + numPersonas * numTestCasesPerPersona, 0);

  logger.debug(
    `Starting dataset synthesis. We'll begin by generating up to ${numPersonas} personas. Each persona will be used to generate ${numTestCasesPerPersona} test cases.`,
  );

  logger.debug(
    `Generating user personas from ${prompts.length} prompt${prompts.length > 1 ? 's' : ''}...`,
  );

  let providerModel: ApiProvider;
  if (typeof provider === 'undefined') {
    providerModel = (await getDefaultProviders()).synthesizeProvider;
  } else {
    providerModel = await loadApiProvider(provider, { basePath: cliState.basePath });
  }

  const personasPrompt = generatePersonasPrompt(prompts, numPersonas);
  logger.debug(`Generated personas prompt:\n${personasPrompt}`);
  const resp = await providerModel.callApi(personasPrompt);
  logger.debug(`Received personas response:\n${resp.output}`);
  invariant(typeof resp.output !== 'undefined', 'resp.output must be defined');
  const output = typeof resp.output === 'string' ? resp.output : JSON.stringify(resp.output);
  const personas = extractPersonas(output);
  invariant(
    Array.isArray(personas) && personas.length > 0,
    'Expected at least one user persona in the response. Check the provider response format.',
  );
  logger.debug(
    `Generated ${personas.length} persona${personas.length === 1 ? '' : 's'}:\n${personas.map((p) => `  - ${p}`).join('\n')}`,
  );

  if (progressBar) {
    progressBar.increment();
  }

  // Extract variable names from the nunjucks template in the prompts
  const variables = extractVariablesFromTemplates(prompts);

  logger.debug(
    `Extracted ${variables.length} variable${variables.length === 1 ? '' : 's'} from prompt${prompts.length === 1 ? '' : 's'}:\n${variables
      .map((v) => `  - ${v}`)
      .join('\n')}`,
  );

  const batchSize = 20;
  const totalTestCases = numPersonas * numTestCasesPerPersona;
  const casesPerPersona = numTestCasesPerPersona;
  const accepted = new Set<string>();

  const generateTestCasesForPersona = async (
    currentTestCases: VarMapping[],
  ): Promise<VarMapping[]> => {
    const remainingForPersona = casesPerPersona - (currentTestCases.length % casesPerPersona);
    const currentBatchSize = Math.min(remainingForPersona, batchSize);

    const personaIndex = Math.floor(currentTestCases.length / casesPerPersona) % personas.length;
    const persona = personas[personaIndex];
    logger.debug(
      `Generating ${currentBatchSize} test cases for persona ${personaIndex + 1} of ${personas.length}...`,
    );

    let personaPrompt = testCasesPrompt(
      prompts,
      persona,
      tests,
      currentBatchSize,
      variables,
      instructions,
    );
    // A repeated persona and batch size would otherwise replay the cached response.
    if (currentTestCases.length > 0) {
      personaPrompt += `\n\n${currentTestCases.length} unique test cases have already been generated. Generate ${currentBatchSize} additional distinct cases.`;
    }
    logger.debug(`Generated persona prompt:\n${personaPrompt}`);

    const personaResponse = await providerModel.callApi(personaPrompt);
    logger.debug(`Received persona response:\n${personaResponse.output}`);

    invariant(
      personaResponse.output !== undefined && personaResponse.output !== null,
      'Expected the test case response to contain a "vars" array of objects.',
    );
    const personaOutput =
      typeof personaResponse.output === 'string'
        ? personaResponse.output
        : JSON.stringify(personaResponse.output);
    const personaResponseObjects = extractJsonObjects(personaOutput);

    const wrapper = personaResponseObjects.find((obj): obj is { vars: VarMapping[] } => {
      const vars = (obj as { vars?: unknown }).vars;
      return (
        Array.isArray(vars) &&
        vars.every((value) => value !== null && typeof value === 'object' && !Array.isArray(value))
      );
    });
    invariant(wrapper, 'Expected the test case response to contain a "vars" array of objects.');
    const candidates = new Map<string, VarMapping>();
    for (const row of wrapper.vars) {
      const key = generatedCaseKey(row);
      if (!accepted.has(key) && !candidates.has(key)) {
        candidates.set(key, row);
      }
    }

    const entries = [...candidates];
    const batch =
      entries.length > remainingForPersona ? sampleArray(entries, remainingForPersona) : entries;
    progressBar?.increment(batch.length);
    return batch.map(([key, row]) => {
      accepted.add(key);
      return row;
    });
  };

  // Deduplication must happen before sampling each persona's contribution.
  return retryWithDeduplication(
    generateTestCasesForPersona,
    totalTestCases,
    undefined,
    (rows) => rows,
  );
}

export function prepareTestCaseGeneration(prompt: string) {
  const testSuite: TestSuite = {
    prompts: [{ label: 'test-case-generation', raw: prompt }],
    providers: [],
    tests: [],
  };
  return { testSuite, variables: extractVariablesFromTemplates([prompt]) };
}

export async function synthesizeFromTestSuite(
  testSuite: TestSuite,
  options: Partial<SynthesizeOptions>,
) {
  return synthesize({
    ...options,
    prompts: testSuite.prompts.map((prompt) => prompt.raw),
    tests: testSuite.tests || [],
  });
}
