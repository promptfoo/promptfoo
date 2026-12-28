import { afterEach, expect, it, vi } from 'vitest';
import { getTraceLinkage } from '../../src/evaluator';
import logger from '../../src/logger';

afterEach(() => vi.restoreAllMocks());

const traceId = 'a'.repeat(32);
const spanId = 'b'.repeat(16);
const valid = traceId + '-' + spanId + '-01';

it('uses the fallback evaluation ID only for traced rows and accepts future versions with extra fields', () => {
  expect(getTraceLinkage(undefined, 'fallback')).toEqual({});
  expect(getTraceLinkage({ traceparent: '01-' + valid + '-extra' }, 'fallback')).toEqual({
    traceId,
    evaluationId: 'fallback',
  });
  expect(
    getTraceLinkage({ traceparent: '00-' + valid, evaluationId: 'context' }, 'fallback'),
  ).toEqual({ traceId, evaluationId: 'context' });
});

it.each([
  'malformed',
  '00--' + spanId + '-01',
  '00-' + traceId.toUpperCase() + '-' + spanId + '-01',
  '00-' + traceId + '-01',
  '00-' + valid + '-extra',
  'ff-' + valid,
  'x1-' + valid,
  '00-' + '0'.repeat(32) + '-' + spanId + '-01',
  '00-' + traceId + '-' + '0'.repeat(16) + '-01',
  '00-z' + valid.slice(1),
  '00-' + traceId + '-xyz-01',
  '00-' + traceId + '-' + spanId + '-zz',
])('omits the trace ID for %s while retaining the evaluation ID', (traceparent) => {
  const warn = vi.spyOn(logger, 'warn');
  expect(getTraceLinkage({ traceparent, evaluationId: 'context' })).toEqual({
    evaluationId: 'context',
  });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('Malformed traceparent'));
});
