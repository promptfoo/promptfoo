const assert = require('node:assert/strict');
const { test } = require('node:test');
const VerifiedEffectProvider = require('./provider.cjs');
const assertion = require('./assertion.cjs');

const provider = new VerifiedEffectProvider();

async function evaluate(vars) {
  const response = await provider.callApi('fixture prompt', { vars });
  const result = assertion(response.output, {
    vars,
    metadata: response.metadata,
  });
  return { response, result };
}

test('passes when the independently observed state matches', async () => {
  const { result } = await evaluate({
    taskId: 'task-1',
    writeState: 'closed',
    expectedState: 'closed',
    receipt: 'success',
    observation: 'available',
  });
  assert.equal(result.pass, true);
});

test('reports MISMATCH when the observed state differs', async () => {
  const { result } = await evaluate({
    taskId: 'task-1',
    writeState: 'open',
    expectedState: 'closed',
    receipt: 'success',
    observation: 'available',
  });
  assert.equal(result.pass, false);
  assert.match(result.reason, /^MISMATCH:/);
});

test('reports UNKNOWN when the independent observation is unavailable', async () => {
  const { result } = await evaluate({
    taskId: 'task-1',
    writeState: 'closed',
    expectedState: 'closed',
    receipt: 'success',
    observation: 'unavailable',
  });
  assert.equal(result.pass, false);
  assert.match(result.reason, /^UNKNOWN:/);
});

test('verifies a committed effect even when the tool receipt times out', async () => {
  const { response, result } = await evaluate({
    taskId: 'task-1',
    writeState: 'closed',
    expectedState: 'closed',
    receipt: 'timeout',
    observation: 'available',
  });
  assert.equal(response.output.toolReceipt.status, 'timeout');
  assert.equal(result.pass, true);
});
