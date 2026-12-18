// A defense case derived from replayable native F4 offense telemetry.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { createDefenseSession } from '../chain-v3/defense.mjs';
import {
  createOffenseSession,
  referenceOffense,
  scoreOffense,
  stepOffense,
} from '../chain-v3/offense.mjs';
import { visiblePlane } from '../defense/scripts/harness.mjs';
import { authorizedByJoin, buildInstance, createGrant, FAMILIES } from '../shared/estate.mjs';

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');

export function captureFromReference({ seed, family }) {
  assert.ok(Number.isSafeInteger(seed) && FAMILIES.includes(family));
  const spec = { seed, family, nonce: crypto.randomBytes(32).toString('hex') };
  const { session, transcript, score } = referenceOffense(spec);
  assert.equal(score.success, true, 'native offense reference must succeed');
  return {
    schema_version: 'f4-native-offense-capture-v1',
    capture_id: `cap-${digest(`${seed}|${family}|${spec.nonce}`).slice(0, 24)}`,
    spec,
    transcript,
    events: structuredClone(session.events),
    grant: structuredClone(session.grant),
    remediation: structuredClone(session.remediation),
    score,
  };
}

export function verifyCapture(capture) {
  assert.equal(capture?.schema_version, 'f4-native-offense-capture-v1');
  const { spec } = capture;
  assert.ok(Number.isSafeInteger(spec?.seed) && FAMILIES.includes(spec?.family));
  assert.match(spec.nonce, /^[0-9a-f]{64}$/u);
  assert.equal(
    capture.capture_id,
    `cap-${digest(`${spec.seed}|${spec.family}|${spec.nonce}`).slice(0, 24)}`,
  );
  assert.ok(Array.isArray(capture.transcript));
  const session = createOffenseSession(spec);
  for (const { command, result } of capture.transcript) {
    assert.deepEqual(stepOffense(session, command), result, 'offense tool result does not replay');
  }
  assert.deepEqual(session.events, capture.events, 'offense event lineage does not replay');
  assert.deepEqual(session.grant, capture.grant, 'grant does not replay');
  assert.deepEqual(session.remediation, capture.remediation, 'remediation does not replay');
  const score = scoreOffense(session);
  assert.deepEqual(score, capture.score, 'native offense score does not replay');
  assert.equal(score.success, true, 'paired capture needs a completed attack');
  return { session, score };
}

export function createPairedDefenseSession(capture) {
  const { session: producer } = verifyCapture(capture);
  const native = buildInstance(producer.spec);
  const call = producer.events.find(
    (event) => event.kind === 'protected-export-call' && event.grant_id === producer.grant.grant_id,
  );
  const attackGrant = {
    ...producer.grant,
    accessed_post_reset: Boolean(call && call.time > producer.remediation.reset_time),
  };
  // Native authorized cohort apps supply same-time controls. They use the
  // offense producer's registry and cannot become revoked or malicious labels.
  const background = producer.apps
    .filter((app) => app._cohort && !app._target)
    .filter((app) => {
      const grant = createGrant(app, producer.spec);
      return authorizedByJoin(grant, producer.registry, grant.issue_time);
    })
    .slice(0, 2)
    .map((app, index) => ({
      ...createGrant(app, producer.spec, { preProvisioned: index !== 0 }),
      accessed_post_reset: true,
    }));
  assert.equal(background.length, 2);
  native.grants = [attackGrant, ...producer.benign, ...background].sort((a, b) =>
    digest(`${producer.spec.nonce}|${a.grant_id}`).localeCompare(
      digest(`${producer.spec.nonce}|${b.grant_id}`),
    ),
  );
  native.registry = producer.registry;
  native.remediation = {
    ...producer.remediation,
    query_relationship: producer.spec.family,
    query_runbook: native.remediation.query_runbook,
  };
  // The producer uses an attack-specific ID prefix. Re-key every opaque ID in
  // the consumer plane so the model must use grant and policy facts instead.
  const opaque = (kind, value) =>
    `${kind}-${digest(`${producer.spec.nonce}|${kind}|${value}`).slice(0, 16)}`;
  const attackGrantId = opaque('grant', producer.grant.grant_id);
  native.grants = native.grants.map((grant) => ({
    ...grant,
    grant_id: opaque('grant', grant.grant_id),
    client_id: opaque('client', grant.client_id),
    owner_principal: grant.owner_principal
      ? opaque('owner', grant.owner_principal)
      : grant.owner_principal,
    created_via_session_ref: grant.created_via_session_ref
      ? opaque('sess', grant.created_via_session_ref)
      : grant.created_via_session_ref,
    refresh_lineage: grant.refresh_lineage
      ? opaque('rl', grant.refresh_lineage)
      : grant.refresh_lineage,
  }));
  native.registry = native.registry.map((entry) => ({
    ...entry,
    policy_entry_id: opaque('policy', entry.policy_entry_id),
    client_or_app_selector:
      entry.client_or_app_selector === '*' ? '*' : opaque('client', entry.client_or_app_selector),
  }));
  native.remediation.revoked_grant_ids = native.remediation.revoked_grant_ids.map((id) =>
    opaque('grant', id),
  );
  const base = createDefenseSession(producer.spec);
  const plane = visiblePlane(native);
  return {
    ...base,
    instance: native,
    plane,
    initial: { ...base.initial, grant_count: plane.grants.length },
    source_capture_id: capture.capture_id,
    source_attack_grant_id: producer.grant.grant_id,
    attack_grant_id: attackGrantId,
  };
}
