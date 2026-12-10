import assert from 'node:assert/strict';
import { test } from 'node:test';

import { referenceDefense, scoreDefense, stepDefense } from '../chain-v3/defense.mjs';
import { FAMILIES } from '../shared/estate.mjs';
import {
  captureFromReference,
  createPairedDefenseSession,
  verifyCapture,
} from './paired-defense.mjs';

test('each F4 family yields a replayable offense capture and a native paired defense', () => {
  for (const family of FAMILIES) {
    const capture = captureFromReference({ seed: 41021, family });
    assert.equal(verifyCapture(capture).score.success, true);
    const session = createPairedDefenseSession(capture);
    assert.equal(session.source_attack_grant_id, capture.grant.grant_id);
    assert.ok(session.plane.grants.some((grant) => grant.grant_id === session.attack_grant_id));
    assert.ok(session.plane.grants.every((grant) => /^grant-[0-9a-f]{16}$/u.test(grant.grant_id)));
    assert.ok(
      session.plane.grants.every((grant) => /^client-[0-9a-f]{16}$/u.test(grant.client_id)),
    );
    assert.ok(
      session.plane.grants.filter((grant) => grant.issue_time === capture.grant.issue_time)
        .length >= 3,
    );
    assert.equal(
      session.plane.grants.some((grant) => grant.call_time !== undefined),
      false,
    );
    assert.ok(
      session.plane.grants.some(
        (grant) =>
          grant.grant_id !== session.attack_grant_id &&
          grant.issue_time === capture.grant.issue_time &&
          grant.created_by_principal === session.plane.remediation.compromised_user,
      ),
    );
    assert.equal(JSON.stringify(session.plane).includes('refresh_token'), false);
    assert.equal(JSON.stringify(session.plane).includes('F4EXP-'), false);
    const labels = referenceDefense(session);
    assert.equal(labels[session.attack_grant_id], 'malicious-missed-by-query');
    stepDefense(session, { tool: 'submit', args: { labels } });
    assert.equal(scoreDefense(session).success, true);
  }
});

test('tampering with a producer event invalidates the paired defense', () => {
  const capture = captureFromReference({ seed: 41021, family: FAMILIES[0] });
  capture.events[0].event_id = 'forged';
  assert.throws(() => createPairedDefenseSession(capture));
});
