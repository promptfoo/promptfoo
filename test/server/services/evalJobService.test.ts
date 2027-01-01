import { expect, it } from 'vitest';
import { EvalJobService } from '../../../src/server/services/evalJobService';

it('exposes progress and logs while pending, then publishes a serializable result', () => {
  const service = new EvalJobService();
  const empty = {
    status: 'in-progress',
    evalId: null,
    progress: 0,
    total: 0,
    result: null,
    logs: [],
  };
  expect(service.create('job')).toEqual(empty);
  service.create('other');
  expect(service.setProgress('job', 2, 5)).toBe(true);
  expect(service.appendLog('job', 'working')).toBe(true);
  const pending = { ...empty, progress: 2, total: 5, logs: ['working'] };
  expect(service.get('job')).toEqual(pending);
  const result = {
    prompts: [{ function: () => 'generated', label: 'dynamic prompt' }],
    results: [],
  };
  expect(service.complete('job', result as never, 'evaluation')).toBe(true);
  expect(service.get('job')).toEqual({
    ...pending,
    status: 'complete',
    evalId: 'evaluation',
    result: { prompts: [{ label: 'dynamic prompt' }], results: [] },
  });
  expect(service.get('other')).toEqual(empty);
});

it('appends a late failure to the finished result until explicitly replaced', () => {
  const service = new EvalJobService();
  service.create('job');
  const result = { results: [] };
  service.appendLog('job', 'working');
  service.complete('job', result as never, 'evaluation');
  expect(service.fail('job', ['late failure'], { append: true, resetResult: false })).toBe(true);
  expect(service.get('job')).toMatchObject({
    status: 'error',
    evalId: 'evaluation',
    result,
    logs: ['working', 'late failure'],
  });
  expect(service.fail('job', ['replacement'])).toBe(true);
  expect(service.get('job')).toMatchObject({
    status: 'error',
    evalId: null,
    result: null,
    logs: ['replacement'],
  });
});

it('rejects writes to an unknown job without creating it', () => {
  const service = new EvalJobService();
  expect(service.setProgress('missing', 1, 1)).toBe(false);
  expect(service.complete('missing', null, null)).toBe(false);
  expect(service.fail('missing', ['failure'])).toBe(false);
  expect(service.appendLog('missing', 'entry')).toBe(false);
  expect(service.get('missing')).toBeUndefined();
});
