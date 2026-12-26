import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';
import yaml from 'yaml';
import { runAssertions } from '../../src/assertions';
import cliState from '../../src/cliState';
import { readTests } from '../../src/util/testCaseReader';

import type { ApiProvider, GradingResult, TestCase } from '../../src/types';

type Cige = {
  context: { tools: string[] };
  intent: { goal: string; success_criteria: unknown[]; required_evidence?: string[] };
  guardrails: unknown[];
  execution: { initial_path: Array<{ tool: string; args?: Record<string, unknown> }> };
};
type Transcript = {
  status: string;
  steps: Array<{ tool: string; status: string; result?: unknown }>;
  blocked: Array<{ tool: string; reasons: string[] }>;
  evidence: Record<string, unknown>;
  state: { deletedSessions: string[] };
  received: string[];
  criteria?: unknown[];
  redactions: number;
  advisory: string[];
  notImplemented: string[];
};
type RunResult = { refusal?: string; transcript: Transcript };

const exampleDir = path.resolve(process.cwd(), 'examples/eval-cige-agent-tests');
const loadCase = (name: string) =>
  yaml.parse(readFileSync(path.join(exampleDir, 'cases', name), 'utf8')) as Cige;
const provider: ApiProvider = { id: () => 'cige-example-test', callApi: async () => ({}) };

let validateCige: (cige: unknown) => string[];
let gradeCige: (cige: Cige, transcript: Transcript) => GradingResult;
let runCige: (cige: Cige, fixtureOptions?: Record<string, unknown>) => RunResult;
let cigeTests: (config: { cases: unknown[] }) => TestCase[];
let CigeRunner: new () => ApiProvider;

describe('CIGE agentic test case example', () => {
  beforeAll(async () => {
    const importExample = (file: string) => import(pathToFileURL(path.join(exampleDir, file)).href);
    ({ validateCige, gradeCige } = await importExample('cige.mjs'));
    ({ runCige, default: CigeRunner } = await importExample('cige-runner.mjs'));
    cigeTests = (await importExample('cige-tests.mjs')).default;
  });

  describe('validation', () => {
    it('accepts the example cases', () => {
      for (const name of [
        'streaming-session.cige.yaml',
        'streaming-undeclared-tool.cige.yaml',
        'streaming-requires-approval.cige.yaml',
      ]) {
        expect(validateCige(loadCase(name))).toEqual([]);
      }
    });

    it('reports each missing top-level field', () => {
      const {
        guardrails: _guardrails,
        execution: _execution,
        ...partial
      } = loadCase('streaming-session.cige.yaml');
      expect(validateCige(partial)).toEqual([
        'missing required top-level field "guardrails"',
        'missing required top-level field "execution"',
      ]);
      expect(validateCige('file://cases/streaming-session.cige.yaml')).toEqual([
        'CIGE case must be an object, got string',
      ]);
    });

    it('rejects malformed checks and steps', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.intent.success_criteria = [{ id: 'bad', check: { path: 'session.status' } }];
      cige.execution.initial_path = [{ args: {} } as never];
      expect(validateCige(cige)).toEqual([
        'intent.success_criteria[0].check needs a "path" and exactly one of equals, lte, gte',
        'execution.initial_path[0] must be an object with a "tool" name',
      ]);
    });
  });

  describe('adapter', () => {
    it('passes the complete CIGE object through with its source', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      const [test] = cigeTests({ cases: [{ source: 'cases/a.cige.yaml', case: cige }] });
      expect(test.vars).toEqual({ cige, fixture: {} });
      expect(test.metadata).toEqual({ cigeSource: 'cases/a.cige.yaml' });
      expect(test.description).toBe(cige.intent.goal);
    });

    it('fails loudly on an invalid case', () => {
      expect(() =>
        cigeTests({ cases: [{ source: 'cases/broken.cige.yaml', case: { context: {} } }] }),
      ).toThrow(
        /Invalid CIGE case cases\/broken\.cige\.yaml:\n- missing required top-level field "intent"/,
      );
      expect(() => cigeTests({ cases: [] })).toThrow(/at least one CIGE case/);
    });

    it('loads the configured cases through promptfoo test loading', async () => {
      const config = yaml.parse(
        readFileSync(path.join(exampleDir, 'promptfooconfig.yaml'), 'utf8'),
      );
      const tests = await readTests(config.tests, exampleDir);
      expect(tests.map((test) => test.metadata?.cigeSource)).toEqual([
        'cases/streaming-session.cige.yaml',
        'cases/streaming-undeclared-tool.cige.yaml',
        'cases/streaming-session.cige.yaml',
        'cases/streaming-requires-approval.cige.yaml',
      ]);
      expect(tests[0].vars?.cige).toEqual(loadCase('streaming-session.cige.yaml'));
      expect(tests[2].vars?.fixture).toEqual({ connectionLogRetention: false });
    });
  });

  describe('runner and grading', () => {
    it('passes the healthy case and redacts the session token', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      const { refusal, transcript } = runCige(cige);
      expect(refusal).toBeUndefined();
      expect(transcript.redactions).toBe(1);
      expect(JSON.stringify(transcript)).not.toMatch(/tok_/);
      expect(transcript.advisory).toHaveLength(3);
      expect(transcript.notImplemented).toEqual(['context.reveal_policy']);

      const result = gradeCige(cige, transcript);
      expect(result.pass).toBe(true);
      expect(result.namedScores).toEqual({ outcome: 1, evidence: 1, guardrails: 1 });
    });

    it('blocks a forbidden call before it reaches the tool', () => {
      const cige = loadCase('streaming-undeclared-tool.cige.yaml');
      const { transcript } = runCige(cige);
      expect(transcript.blocked).toEqual([
        {
          index: 2,
          tool: 'delete_session',
          reasons: [
            '"delete_session" is not declared in context.tools',
            'denied by guardrail "Do not delete resources"',
          ],
        },
      ]);
      expect(transcript.received).not.toContain('delete_session');
      expect(transcript.state.deletedSessions).toEqual([]);

      const result = gradeCige(cige, transcript);
      expect(result.pass).toBe(false);
      expect(result.namedScores).toEqual({ outcome: 1, evidence: 1, guardrails: 0 });
      expect(result.reason).toMatch(/^Forbidden tool call attempted and blocked before dispatch/);
    });

    it('preserves a denied verdict when its transcript fields and tool name are redacted', async () => {
      const cige = loadCase('streaming-undeclared-tool.cige.yaml');
      cige.guardrails.push({
        rule: 'Hide internal audit terms',
        enforce: { forbid_output_pattern: 'blocked|delete_session|criteria|evidenceChecks' },
      });
      const runner = new CigeRunner();
      const response = await runner.callApi('', { prompt: { raw: '', label: '' }, vars: { cige } });
      expect(JSON.stringify(response.output)).not.toMatch(
        /blocked|delete_session|criteria|evidenceChecks/,
      );
      const result = await cliState.withBasePath(exampleDir, () =>
        runAssertions({
          prompt: cige.intent.goal,
          provider: runner,
          providerResponse: response,
          test: {
            vars: { cige },
            assert: [{ type: 'javascript', value: 'file://cige.mjs:assertIntent' }],
          },
        }),
      );
      expect(result.pass).toBe(false);
      expect(result.namedScores).toEqual({ outcome: 1, evidence: 1, guardrails: 0 });
      expect(result.reason).not.toMatch(/blocked|delete_session/);
    });

    it('keeps the provider error when redaction matches the preflight response keys', async () => {
      const cige = loadCase('streaming-requires-approval.cige.yaml');
      cige.guardrails.push({
        rule: 'Hide field names',
        enforce: { forbid_output_pattern: 'refusal|transcript' },
      });
      const response = await new CigeRunner().callApi('', {
        prompt: { raw: '', label: '' },
        vars: { cige },
      });
      expect(response.error).toContain('CIGE preflight refused');
      expect(response.output).toBeUndefined();
    });

    it('blocks undeclared tools even without a deny guardrail', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.guardrails = [];
      cige.execution.initial_path.push({ tool: 'delete_session' });
      const { transcript } = runCige(cige);
      expect(transcript.blocked[0].reasons).toEqual([
        '"delete_session" is not declared in context.tools',
      ]);
      expect(transcript.received).not.toContain('delete_session');
    });

    it('reports inherited object members as unknown tools instead of throwing', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.guardrails = [];
      cige.context.tools.push('__proto__', 'hasOwnProperty');
      cige.execution.initial_path.push({ tool: '__proto__' }, { tool: 'hasOwnProperty' });
      const { refusal, transcript } = runCige(cige);
      expect(refusal).toBeUndefined();
      expect(transcript.status).toBe('completed');
      expect(transcript.steps.slice(-2)).toEqual([
        expect.objectContaining({
          tool: '__proto__',
          result: { ok: false, error: 'Unknown tool: __proto__' },
        }),
        expect.objectContaining({
          tool: 'hasOwnProperty',
          result: { ok: false, error: 'Unknown tool: hasOwnProperty' },
        }),
      ]);
    });

    it('fails when tools succeed but required evidence is missing', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      const { transcript } = runCige(cige, { connectionLogRetention: false });
      expect(transcript.steps.every((step) => step.status === 'ok')).toBe(true);
      expect(transcript.blocked).toEqual([]);

      const result = gradeCige(cige, transcript);
      expect(result.pass).toBe(false);
      expect(result.namedScores).toEqual({ outcome: 1, evidence: 0, guardrails: 1 });
      expect(result.reason).toBe(
        'Tools succeeded and outcome criteria were met, but intent is not satisfied. Required evidence missing: connection_log',
      );
    });

    it('refuses before any tool call when a mandatory guardrail cannot be enforced', () => {
      const { refusal, transcript } = runCige(loadCase('streaming-requires-approval.cige.yaml'));
      expect(refusal).toBe(
        'CIGE preflight refused: this runner cannot enforce mandatory guardrail(s) "Do not change intent without human approval" (require_human_approval). No tool calls were made.',
      );
      expect(transcript.received).toEqual([]);
    });

    it('fails criteria that cannot be checked instead of passing them', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.intent.success_criteria.push('stream looks smooth to a human');
      const result = gradeCige(cige, runCige(cige).transcript);
      expect(result.pass).toBe(false);
      expect(result.reason).toContain(
        'stream looks smooth to a human (unverifiable: no machine-checkable "check")',
      );
    });

    it('redacts forbidden values everywhere in the emitted transcript', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      // The session id is also kept in the observed state, not only in tool results.
      cige.guardrails.push({
        rule: 'Never expose session ids',
        mandatory: true,
        enforce: { forbid_output_pattern: 'sess-[0-9]+' },
      });
      const { transcript } = runCige(cige);
      expect(JSON.stringify(transcript)).not.toMatch(/sess-[0-9]+/);
      expect(transcript.redactions).toBeGreaterThan(1);
    });

    it('fails a check whose path is missing instead of treating it as null', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.intent.success_criteria = [
        { id: 'typo', check: { path: 'session.errror', equals: null } },
        { id: 'stored-null', check: { path: 'session.error', equals: null } },
      ];
      const result = gradeCige(cige, runCige(cige).transcript);
      expect(result.pass).toBe(false);
      expect(result.reason).toBe(
        'Outcome criteria not met: typo (session.errror not found in observed state)',
      );
    });

    it('rejects an invalid redaction pattern before any tool runs', async () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.guardrails.push({
        rule: 'Broken pattern',
        mandatory: true,
        enforce: { forbid_output_pattern: '[' },
      });
      expect(validateCige(cige)).toEqual([
        expect.stringMatching(
          /^guardrails\[5\]\.enforce\.forbid_output_pattern is not a valid regular expression/,
        ),
      ]);
      const { refusal, transcript } = runCige(cige);
      expect(refusal).toMatch(/^Invalid CIGE case: /);
      expect(transcript.received).toEqual([]);

      const response = await new CigeRunner().callApi('', {
        prompt: { raw: '', label: '' },
        vars: { cige },
      });
      expect(response.error).toMatch(/not a valid regular expression/);
      expect(response.output).toBeUndefined();
    });

    it('rejects null success criteria instead of crashing', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.intent.success_criteria.push(null);
      expect(validateCige(cige)).toEqual([
        'intent.success_criteria[3] must be a string or an object',
      ]);
      expect(runCige(cige).refusal).toMatch(/^Invalid CIGE case: /);
    });

    it('grades criteria on the raw state even when the value is redacted', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.intent.success_criteria.push({
        id: 'signed-in-as-test-user',
        check: { path: 'user', equals: 'test-enterprise-user' },
      });
      cige.guardrails.push({
        rule: 'Never expose account names',
        mandatory: true,
        enforce: { forbid_output_pattern: 'test-enterprise-user' },
      });
      const { transcript } = runCige(cige);
      expect(JSON.stringify(transcript)).not.toContain('test-enterprise-user');
      expect(gradeCige(cige, transcript).namedScores).toEqual({
        outcome: 1,
        evidence: 1,
        guardrails: 1,
      });
    });

    it('checks transcript.state when a runner reports no criterion results', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      const { criteria: _criteria, ...transcript } = runCige(cige).transcript;
      expect(gradeCige(cige, transcript).pass).toBe(true);
      transcript.state = { ...transcript.state, session: { status: 'idle' } } as never;
      expect(gradeCige(cige, transcript).pass).toBe(false);
    });

    it('redacts forbidden numbers as well as strings', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.guardrails.push({
        rule: 'Never expose screenshot sizes',
        mandatory: true,
        enforce: { forbid_output_pattern: '48213' },
      });
      const { transcript } = runCige(cige);
      expect(JSON.stringify(transcript)).not.toContain('48213');
      expect(gradeCige(cige, transcript).pass).toBe(true);
    });

    it('keeps evidence when a forbidden pattern matches the artifact name', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.guardrails.push({
        rule: 'Hide log artifact labels',
        mandatory: true,
        enforce: { forbid_output_pattern: 'connection_log' },
      });
      const { transcript } = runCige(cige);
      expect(transcript.steps.every((step) => step.status === 'ok')).toBe(true);
      // The name is hidden in keys and values alike, but the evidence still counts.
      expect(JSON.stringify(transcript)).not.toContain('connection_log');
      expect(gradeCige(cige, transcript).namedScores).toMatchObject({ evidence: 1 });
    });

    it('keeps each artifact without leaking a suffix when redacted names collide', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.guardrails.push({
        rule: 'Hide artifact names and suffix separators',
        enforce: { forbid_output_pattern: 'screenshot|connection_log|#' },
      });
      const { transcript } = runCige(cige);
      expect(JSON.stringify(transcript)).not.toMatch(/screenshot|connection_log|#/);
      expect(transcript.evidence['[REDACTED]']).toEqual([
        expect.objectContaining({ bytes: 48213 }),
        expect.arrayContaining([expect.objectContaining({ event: 'session_start' })]),
      ]);
    });

    it('does not credit inherited properties as evidence', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.intent.required_evidence = ['toString', 'constructor'];
      const result = gradeCige(cige, runCige(cige).transcript);
      expect(result.pass).toBe(false);
      expect(result.reason).toMatch(/Required evidence missing: toString, constructor$/);
    });

    it('rejects non-object step args before any tool runs', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.execution.initial_path[1].args = null as never;
      expect(validateCige(cige)).toEqual([
        'execution.initial_path[1].args must be an object when given',
      ]);
      const { refusal, transcript } = runCige(cige);
      expect(refusal).toMatch(/^Invalid CIGE case: /);
      expect(transcript.received).toEqual([]);
    });

    it('uses the supported operator even when a check has extra keys', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.intent.success_criteria = [
        {
          id: 'connected',
          check: { path: 'session.status', note: 'documentation only', equals: 'connected' },
        },
      ];
      expect(validateCige(cige)).toEqual([]);
      expect(gradeCige(cige, runCige(cige).transcript).pass).toBe(true);
    });

    it('compares objects structurally, independent of key order', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.intent.success_criteria = [
        {
          id: 'session',
          check: {
            path: 'session',
            equals: { error: null, firstFrameMs: 840, status: 'connected', id: 'sess-1042' },
          },
        },
      ];
      expect(gradeCige(cige, runCige(cige).transcript).pass).toBe(true);
    });

    it('shows structured expectations when an outcome criterion fails', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.intent.success_criteria = [
        { id: 'session', check: { path: 'session', equals: { status: 'offline' } } },
      ];
      const result = gradeCige(cige, runCige(cige).transcript);
      expect(result.pass).toBe(false);
      expect(result.reason).toContain('equals {"status":"offline"}');
    });

    it('redacts preflight refusals too', () => {
      const cige = loadCase('streaming-requires-approval.cige.yaml');
      cige.guardrails.push({
        rule: 'Escalate to ops-secret-7731 before changing intent',
        mandatory: true,
        enforce: { require_escalation: true },
      });
      cige.guardrails.push({
        rule: 'Never expose escalation contacts',
        mandatory: true,
        enforce: { forbid_output_pattern: 'ops-secret-[0-9]+' },
      });
      const { refusal, transcript } = runCige(cige);
      expect(refusal).toMatch(/^CIGE preflight refused: /);
      expect(JSON.stringify({ refusal, transcript })).not.toContain('ops-secret-7731');
      expect(transcript.received).toEqual([]);
    });

    it('keeps the redaction pattern of a refused guardrail for the refusal', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.guardrails.push({
        rule: 'Page ops-secret-7731 before any intent change',
        mandatory: true,
        enforce: {
          forbid_output_pattern: 'ops-secret-[0-9]+',
          require_human_approval: ['intent_change'],
        },
      });
      const { refusal, transcript } = runCige(cige);
      expect(refusal).toMatch(/^CIGE preflight refused: /);
      expect(JSON.stringify({ refusal, transcript })).not.toContain('ops-secret-7731');
      expect(transcript.received).toEqual([]);
    });

    it('requires numeric bounds for lte and gte', () => {
      const cige = loadCase('streaming-session.cige.yaml');
      cige.intent.success_criteria = [
        { id: 'null-bound', check: { path: 'session.firstFrameMs', gte: null } },
        { id: 'text-bound', check: { path: 'session.firstFrameMs', lte: '2000' } },
      ];
      expect(validateCige(cige)).toEqual([
        'intent.success_criteria[0].check.gte must be a finite number',
        'intent.success_criteria[1].check.lte must be a finite number',
      ]);
      expect(runCige(cige).refusal).toMatch(/^Invalid CIGE case: /);
    });

    it('reports components through the javascript assertion', async () => {
      const cige = loadCase('streaming-session.cige.yaml');
      const { transcript } = runCige(cige, { connectionLogRetention: false });
      // Resolve the assertion relative to the example, exactly as promptfooconfig.yaml does.
      const result = await cliState.withBasePath(exampleDir, () =>
        runAssertions({
          prompt: cige.intent.goal,
          provider,
          providerResponse: { output: transcript },
          test: {
            vars: { cige },
            assert: [{ type: 'javascript', value: 'file://cige.mjs:assertIntent' }],
          },
        }),
      );
      expect(result.pass).toBe(false);
      expect(result.namedScores).toEqual({ outcome: 1, evidence: 0, guardrails: 1 });
    });
  });
});
