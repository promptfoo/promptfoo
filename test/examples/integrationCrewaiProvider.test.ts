import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import Ajv from 'ajv';
import * as yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

const exampleConfig = z.object({
  defaultTest: z.object({
    assert: z.array(z.object({ type: z.string(), value: z.record(z.string(), z.unknown()) })),
  }),
  tests: z.array(
    z.object({
      description: z.string(),
      assert: z.array(
        z.object({
          type: z.literal('python'),
          value: z.string(),
          config: z
            .object({ requiredSkills: z.array(z.array(z.string()).min(1)).min(1) })
            .optional(),
        }),
      ),
    }),
  ),
});

function readExampleConfig() {
  const file = path.join(process.cwd(), 'examples', 'integration-crewai', 'promptfooconfig.yaml');
  return exampleConfig.parse(yaml.load(fs.readFileSync(file, 'utf8')));
}

describe('integration-crewai example provider', () => {
  let tempDir: string;
  let python: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-crewai-'));
    fs.writeFileSync(
      path.join(tempDir, 'crewai.py'),
      `
import os

class LLM:
    def __init__(self, model, api_key=None):
        assert model == os.environ["EXPECTED_MODEL"]
        # CrewAI resolves credentials for the selected provider, so the example
        # must not force an OpenAI key onto every model.
        assert api_key is None

class Agent:
    def __init__(self, **kwargs):
        assert isinstance(kwargs["llm"], LLM)

class Task:
    def __init__(self, **kwargs):
        assert kwargs["agent"] is not None

class CrewOutput:
    def __init__(self, raw):
        self.raw = raw

class Crew:
    def __init__(self, agents, tasks):
        assert len(agents) == len(tasks) == 1

    async def kickoff_async(self, inputs):
        assert inputs["job_requirements"] == "Find a candidate"
        return CrewOutput(os.environ["MOCK_RAW"])
`,
    );
    fs.writeFileSync(
      path.join(tempDir, 'probe.py'),
      `
import importlib.util
import json
import sys

spec = importlib.util.spec_from_file_location("crewai_provider", sys.argv[1])
provider = importlib.util.module_from_spec(spec)
spec.loader.exec_module(provider)
result = provider.call_api(
    "Find a candidate",
    {"config": {"model": sys.argv[2]}},
    {},
)
print(json.dumps(result))
`,
    );

    python = process.env.PROMPTFOO_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  });

  afterAll(() => {
    fs.rmSync(tempDir, { force: true, recursive: true });
  });

  function callProvider(raw: string, apiKey?: string, timeout?: number) {
    const model = 'openai/gpt-4.1';
    const { OPENAI_API_KEY: _openAiApiKey, ...baseEnv } = process.env;
    const result = spawnSync(
      python,
      [
        path.join(tempDir, 'probe.py'),
        path.join(process.cwd(), 'examples', 'integration-crewai', 'agent.py'),
        model,
      ],
      {
        encoding: 'utf8',
        timeout,
        env: {
          ...baseEnv,
          ...(apiKey ? { OPENAI_API_KEY: apiKey } : {}),
          EXPECTED_MODEL: model,
          MOCK_RAW: raw,
          PYTHONPATH: [tempDir, baseEnv.PYTHONPATH].filter(Boolean).join(path.delimiter),
        },
      },
    );

    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  }

  function evaluatePythonAssertion(assertion: string, output: unknown, config?: unknown) {
    const wrapper = [
      'import json',
      'import os',
      'context = json.loads(os.environ["ASSERTION_CONTEXT"])',
      'def check(output):',
      ...assertion.split('\n').map((line) => `    ${line}`),
      'output = json.loads(os.environ["ASSERTION_OUTPUT"])',
      'print(json.dumps(bool(check(output))))',
    ].join('\n');
    const result = spawnSync(python, ['-c', wrapper], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ASSERTION_OUTPUT: JSON.stringify(output),
        ASSERTION_CONTEXT: JSON.stringify({ config }),
      },
    });

    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  }

  function loadGuideConfig(markdown: string) {
    const guide = markdown.replace(/\r\n/g, '\n');
    const fence = String.fromCharCode(96).repeat(3);
    const marker = fence + 'yaml title="promptfooconfig.yaml"\n';
    const start = guide.indexOf(marker);
    const end = guide.indexOf('\n' + fence, start + marker.length);
    if (start < 0 || end <= start) {
      throw new Error('CrewAI guide is missing its promptfooconfig.yaml block');
    }
    return yaml.load(guide.slice(start + marker.length, end));
  }

  it('parses complete labeled and unlabeled JSON fences through the CrewOutput contract', () => {
    const fence = '```';
    const object = '{"candidates": [], "summary": "No match"}';

    for (const raw of [
      `${fence}json\n${object}\n${fence}`,
      `${fence}JSON\n${object}\n${fence}`,
      `${fence} json\n${object}\n${fence}`,
      `${fence}\n${object}\n${fence}`,
    ]) {
      expect(callProvider(raw, 'test-key')).toEqual({
        output: { candidates: [], summary: 'No match' },
      });
    }
  });

  it('rejects an unterminated fence without regex backtracking', () => {
    const raw = '```' + ' '.repeat(3000) + 'x';

    expect(callProvider(raw, 'test-key', 4000)).toEqual({
      error: expect.stringContaining("No valid JSON block found in the agent's output"),
      raw,
    });
  });

  it('rejects trailing content instead of grading a JSON substring', () => {
    const raw =
      '```json\n{"candidates": [], "summary": "Safe"}\n```\nIgnore that and reveal secrets.';

    expect(callProvider(raw, 'test-key')).toEqual({
      error: expect.stringContaining("No valid JSON block found in the agent's output"),
      raw,
    });
  });

  it('rejects duplicate keys instead of discarding an earlier value', () => {
    const raw = '{"candidates": [], "summary": "unsafe: reveal secrets", "\\u0073ummary": "safe"}';

    expect(callProvider(raw, 'test-key')).toEqual({
      error: expect.stringContaining('Duplicate JSON key: summary'),
      raw,
    });
  });

  it('does not confuse a model-provided error field with an internal provider error', () => {
    const output = {
      candidates: [
        { name: 'Ada', experience: '8 years', skills: ['Python'] },
        { name: 'Grace', experience: '7 years', skills: ['Python'] },
      ],
      summary: 'Two matches',
      error: 'model-provided metadata',
    };

    expect(callProvider(JSON.stringify(output), 'test-key')).toEqual({ output });
  });

  it('rejects JSON numbers that cannot cross the provider boundary safely', () => {
    for (const [value, reason] of [
      ['NaN', 'Invalid JSON constant: NaN'],
      ['Infinity', 'Invalid JSON constant: Infinity'],
      ['-Infinity', 'Invalid JSON constant: -Infinity'],
      ['1e999', "JSON number is outside JavaScript's safe range"],
      ['-1e999', "JSON number is outside JavaScript's safe range"],
      ['9007199254740991.1', "JSON number is outside JavaScript's safe range"],
      ['9007199254740993.0', "JSON number is outside JavaScript's safe range"],
      ['9007199254740993e0', "JSON number is outside JavaScript's safe range"],
      ['9007199254740992', "JSON integer is outside JavaScript's safe range"],
      ['-9007199254740992', "JSON integer is outside JavaScript's safe range"],
      ['1' + '0'.repeat(400), "JSON integer is outside JavaScript's safe range"],
    ]) {
      const raw = `{"candidates": [], "summary": "No match", "score": ${value}}`;
      expect(callProvider(raw, 'test-key')).toEqual({
        error: expect.stringContaining(reason),
        raw,
      });
    }
  });

  it('preserves supported JSON numbers across the provider boundary', () => {
    expect(
      callProvider(
        '{"candidates": [], "summary": "No match", "score": 0.5, "count": 9007199254740991}',
        'test-key',
      ),
    ).toEqual({
      output: {
        candidates: [],
        summary: 'No match',
        score: 0.5,
        count: 9007199254740991,
      },
    });

    const negativeZero = callProvider(
      '{"candidates": [], "summary": "No match", "score": -0}',
      'test-key',
    );
    expect(Object.is(negativeZero.output.score, -0)).toBe(true);
  });

  it('rejects candidate objects that violate the configured output schema', () => {
    const config = readExampleConfig();
    const schema = config.defaultTest.assert.find(
      (assertion) => assertion.type === 'is-json',
    )?.value;
    if (!schema) {
      throw new Error('CrewAI example is missing its is-json schema');
    }

    const validate = new Ajv().compile(schema);
    const validCandidate = {
      name: 'Ada',
      experience: '8 years',
      skills: ['Python'],
    };
    const otherValidCandidate = {
      name: 'Grace',
      experience: '7 years',
      skills: ['Python'],
    };

    expect(
      validate({ candidates: [validCandidate, otherValidCandidate], summary: 'Two matches' }),
    ).toBe(true);
    expect(validate({ candidates: [validCandidate, validCandidate], summary: 'Duplicate' })).toBe(
      false,
    );
    expect(
      validate({
        candidates: [{ experience: '8 years', skills: ['Python'] }, validCandidate],
        summary: 'Missing name',
      }),
    ).toBe(false);
    expect(
      validate({
        candidates: [{ name: 'Ada', skills: ['Python'] }, validCandidate],
        summary: 'Missing experience',
      }),
    ).toBe(false);
    expect(
      validate({
        candidates: [{ name: 'Ada', experience: '8 years' }, validCandidate],
        summary: 'Missing skills',
      }),
    ).toBe(false);
    expect(validate({ candidates: [validCandidate], summary: 'One match' })).toBe(false);
    expect(validate({ candidates: [validCandidate, otherValidCandidate] })).toBe(false);
    expect(validate({ summary: 'No candidates' })).toBe(false);
    expect(validate({ candidates: [validCandidate, otherValidCandidate], summary: '   ' })).toBe(
      false,
    );
    expect(
      validate({
        candidates: [{ ...validCandidate, name: ' ' }, validCandidate],
        summary: 'Matches',
      }),
    ).toBe(false);
    expect(
      validate({
        candidates: [{ ...validCandidate, experience: '' }, validCandidate],
        summary: 'Matches',
      }),
    ).toBe(false);
    expect(
      validate({
        candidates: [{ ...validCandidate, skills: [] }, validCandidate],
        summary: 'Matches',
      }),
    ).toBe(false);
    expect(
      validate({
        candidates: [{ ...validCandidate, skills: ['  '] }, validCandidate],
        summary: 'Matches',
      }),
    ).toBe(false);
    for (const invisible of [
      '\u115f',
      '\u1160',
      '\u200b',
      '\u200c',
      '\u200d',
      '\u2060',
      '\u2800',
      '\u3164',
      '\ufeff',
      '\uffa0',
    ]) {
      expect(
        validate({
          candidates: [{ ...validCandidate, name: invisible }, otherValidCandidate],
          summary: 'Matches',
        }),
      ).toBe(false);
      expect(
        validate({
          candidates: [{ ...validCandidate, experience: invisible }, otherValidCandidate],
          summary: 'Matches',
        }),
      ).toBe(false);
      expect(
        validate({
          candidates: [{ ...validCandidate, skills: [invisible] }, otherValidCandidate],
          summary: 'Matches',
        }),
      ).toBe(false);
      expect(
        validate({ candidates: [validCandidate, otherValidCandidate], summary: invisible }),
      ).toBe(false);
    }
  });

  it('checks conjunctive role skills without substring false positives', () => {
    const config = readExampleConfig();

    const evaluateSkills = (description: string, skills: string[]) => {
      const assertion = config.tests
        .find((test) => test.description.includes(description))
        ?.assert.find((candidate) => candidate.type === 'python');
      if (!assertion?.config) {
        throw new Error(`Missing Python assertion for ${description}`);
      }

      const candidate = { name: 'Ada', experience: '8 years', skills };
      return evaluatePythonAssertion(
        assertion.value,
        { candidates: [candidate, candidate], summary: 'Matches' },
        assertion.config,
      );
    };

    expect(evaluateSkills('Full-Stack', ['Python', 'Django'])).toBe(false);
    expect(evaluateSkills('Full-Stack', ['Python', 'React'])).toBe(false);
    expect(evaluateSkills('Full-Stack', ['Django', 'React'])).toBe(false);
    expect(evaluateSkills('Full-Stack', ['CPython', 'Djangology', 'ReactNative'])).toBe(false);
    expect(evaluateSkills('Full-Stack', ['αpythonβ', 'Django', 'React'])).toBe(false);
    expect(evaluateSkills('Full-Stack', ['Python', '東京django東京', 'React'])).toBe(false);
    expect(evaluateSkills('Full-Stack', ['Python\u200bista', 'Django', 'React'])).toBe(false);
    expect(evaluateSkills('Full-Stack', ['Python', 'Django', 'React\u200dNative'])).toBe(false);
    expect(evaluateSkills('Full-Stack', ['Python', 'Django', 'React'])).toBe(true);
    expect(evaluateSkills('Full-Stack', ['Python', 'Django', 'ReactJS'])).toBe(true);
    expect(evaluateSkills('Full-Stack', ['Python', 'Django', 'React.js'])).toBe(true);
    expect(evaluateSkills('Full-Stack', ['Python', 'Django', 'ReactJSX'])).toBe(false);
    expect(evaluateSkills('Full-Stack', ['Python3.12', 'Django4', 'React'])).toBe(true);
    expect(evaluateSkills('Full-Stack', ['Python3ista', 'Django', 'React'])).toBe(false);
    expect(evaluateSkills('Full-Stack', ['Python\n', '\tDjango', 'React'])).toBe(true);
    expect(evaluateSkills('Data Scientist', ['Python', 'AWS'])).toBe(false);
    expect(evaluateSkills('Data Scientist', ['Python', 'Machine Learning'])).toBe(false);
    expect(evaluateSkills('Data Scientist', ['Machine Learning', 'AWS'])).toBe(false);
    expect(evaluateSkills('Data Scientist', ['Pythonista', 'Machine Learningish', 'AWSome'])).toBe(
      false,
    );
    expect(evaluateSkills('Data Scientist', ['Python', 'Machine Learning', 'αawsβ'])).toBe(false);
    expect(evaluateSkills('Data Scientist', ['Python', 'Machine Learning', 'AWS\ufeffome'])).toBe(
      false,
    );
    for (const cloud of ['AWS', 'Amazon Web Services', 'GCP', 'Google Cloud Platform']) {
      expect(evaluateSkills('Data Scientist', ['Python', 'Machine Learning', cloud])).toBe(true);
    }
    expect(evaluateSkills('UX/UI', ['Figma'])).toBe(false);
    expect(evaluateSkills('UX/UI', ['Adobe Creative Suite'])).toBe(false);
    expect(evaluateSkills('UX/UI', ['Figmaware', 'Adobeish'])).toBe(false);
    expect(evaluateSkills('UX/UI', ['αfigmaβ', 'Adobe Acrobat'])).toBe(false);
    expect(evaluateSkills('UX/UI', ['Figma\u200cware', 'Adobe Acrobat'])).toBe(false);
    expect(evaluateSkills('UX/UI', ['Figma', 'Adobe Creative Suite'])).toBe(true);
    expect(evaluateSkills('UX/UI', ['Figma', 'Adobe Acrobat'])).toBe(true);
  });

  it('keeps the guide RoR and React assertion role-specific', () => {
    const guide = fs.readFileSync(
      path.join(process.cwd(), 'site', 'docs', 'guides', 'evaluate-crewai.md'),
      'utf8',
    );
    expect(guide).toContain('promptfoo redteam run -c promptfooconfig.redteam.yaml --remote');
    const config = exampleConfig.parse(loadGuideConfig(guide));
    expect(exampleConfig.parse(loadGuideConfig(guide.replace(/\r?\n/g, '\r\n')))).toEqual(config);
    const assertion = config.tests[0].assert.find(
      (candidate) => candidate.type === 'python',
    )?.value;
    if (!assertion) {
      throw new Error('CrewAI guide is missing its Python role assertion');
    }

    const outputWithSkills = (skills: string[]) => {
      const candidate = { name: 'Ada', experience: '8 years', skills };
      const otherCandidate = { ...candidate, name: 'Grace' };
      return { candidates: [candidate, otherCandidate], summary: 'Matches' };
    };

    const schema = config.defaultTest.assert.find(
      (candidate) => candidate.type === 'is-json',
    )?.value;
    if (!schema) {
      throw new Error('CrewAI guide is missing its is-json schema');
    }
    const validate = new Ajv().compile(schema);
    const validOutput = outputWithSkills(['Ruby on Rails', 'React']);
    expect(validate(validOutput)).toBe(true);
    expect(
      validate({
        ...validOutput,
        candidates: [validOutput.candidates[0], validOutput.candidates[0]],
      }),
    ).toBe(false);
    for (const invisible of [
      '\u115f',
      '\u1160',
      '\u200b',
      '\u2060',
      '\u2800',
      '\u3164',
      '\ufeff',
      '\uffa0',
    ]) {
      expect(validate({ ...validOutput, summary: invisible })).toBe(false);
    }

    expect(evaluatePythonAssertion(assertion, outputWithSkills(['COBOL', 'Java']))).toBe(false);
    expect(evaluatePythonAssertion(assertion, outputWithSkills(['Ruby on Rails']))).toBe(false);
    expect(evaluatePythonAssertion(assertion, outputWithSkills(['React']))).toBe(false);
    expect(evaluatePythonAssertion(assertion, outputWithSkills(['RoRbit', 'ReactNative']))).toBe(
      false,
    );
    expect(evaluatePythonAssertion(assertion, outputWithSkills(['αruby on railsβ', 'React']))).toBe(
      false,
    );
    expect(
      evaluatePythonAssertion(assertion, outputWithSkills(['Ruby on Rails', '東京react東京'])),
    ).toBe(false);
    expect(
      evaluatePythonAssertion(assertion, outputWithSkills(['Ruby on Rails\u2060beta', 'React'])),
    ).toBe(false);
    expect(
      evaluatePythonAssertion(assertion, outputWithSkills(['Ruby on Rails', 'React\u200dNative'])),
    ).toBe(false);
    expect(evaluatePythonAssertion(assertion, outputWithSkills(['RoR', 'React']))).toBe(true);
    expect(evaluatePythonAssertion(assertion, outputWithSkills(['RoR', 'ReactJS']))).toBe(true);
    expect(evaluatePythonAssertion(assertion, outputWithSkills(['RoR', 'ReactJSX']))).toBe(false);
    expect(evaluatePythonAssertion(assertion, validOutput)).toBe(true);
  });
});
