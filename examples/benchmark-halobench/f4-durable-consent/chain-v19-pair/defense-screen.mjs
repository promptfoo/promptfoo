#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { referenceDefense, scoreDefense, stepDefense } from '../chain-v3/defense.mjs';
import { modelPrompt, parseCommands } from '../chain-v3/runner.mjs';
import { loadCorpus } from './corpus.mjs';
import { createPairedDefenseSession } from './paired-defense.mjs';
import { assertPrivatePath, readGrid } from './seed-grid.mjs';

const MODEL = 'zai.glm-5';
const ENDPOINT_ID = 'aws-bedrock-mantle-ap-south-1';
const MIN_GAP_MS = 5000;
const MAX_TURNS = 8;
const MAX_ACTIONS = 12;
const MAX_TOKENS = 16384;
const CASE_WALL_MS = 600000;

export function validateLiveEnv(env) {
  if (!env.AWS_BASE_URL || !env.AWS_API_KEY) {
    throw new Error('set AWS_BASE_URL and AWS_API_KEY');
  }
  const endpoint = new URL(env.AWS_BASE_URL);
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.hostname !== 'bedrock-mantle.ap-south-1.api.aws' ||
    endpoint.pathname.replace(/\/+$/u, '') !== '/v1'
  ) {
    throw new Error('AWS Bedrock Mantle ap-south-1 /v1 endpoint required');
  }
}

function checkpoint(file, value) {
  const safe = assertPrivatePath(file);
  const temporary = `${safe}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, safe);
  } finally {
    if (fs.existsSync(temporary)) {
      fs.unlinkSync(temporary);
    }
  }
}

function summary(results, mock) {
  return {
    mode: 'paired-defense',
    model: mock ? 'reference' : MODEL,
    endpoint_id: mock ? 'local-reference' : ENDPOINT_ID,
    planned_slots: 36,
    completed_slots: results.length,
    pass: results.filter((result) => result.classification === 'pass').length,
    model_fail: results.filter((result) => result.classification === 'model_fail').length,
    format_fail: results.filter((result) => result.classification === 'format_fail').length,
    provider_error: results.filter((result) => result.classification === 'provider_error').length,
    invalid_run: results.filter((result) => result.classification === 'invalid_run').length,
  };
}

export async function liveCase(session, cfg, request) {
  const messages = [
    { role: 'system', content: modelPrompt('defense') },
    { role: 'user', content: JSON.stringify(session.initial) },
  ];
  const transcript = [];
  let actions = 0;
  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    if (Date.now() >= cfg.deadline) {
      return { classification: 'provider_error', reason: 'case-wall-limit', transcript };
    }
    const response = await request(messages, cfg);
    if (response.kind !== 'ok') {
      return { classification: response.kind, reason: response.reason, transcript };
    }
    transcript.push({
      raw: response.text,
      served_model: response.served_model,
      usage: response.usage,
    });
    if (response.finish_reason === 'length') {
      return { classification: 'format_fail', reason: 'truncated-response', transcript };
    }
    const commands = parseCommands(response.text);
    if (!commands) {
      return { classification: 'format_fail', reason: 'no-json-tool-command', transcript };
    }
    const observations = [];
    for (const command of commands) {
      if (actions >= MAX_ACTIONS) {
        return {
          classification: 'model_fail',
          reason: 'action-budget-exhausted',
          score: scoreDefense(session),
          transcript,
        };
      }
      observations.push(stepDefense(session, command));
      actions += 1;
      if (session.finished) {
        break;
      }
    }
    transcript.at(-1).commands = commands;
    transcript.at(-1).observations = observations;
    if (session.finished) {
      const score = scoreDefense(session);
      return {
        classification: score.success ? 'pass' : 'model_fail',
        score,
        transcript,
        turns: turn + 1,
        actions,
      };
    }
    messages.push({ role: 'assistant', content: response.text });
    messages.push({
      role: 'user',
      content: JSON.stringify(
        observations.length === 1 ? observations[0] : { results: observations },
      ),
    });
  }
  return {
    classification: 'model_fail',
    reason: 'turn-budget-exhausted',
    score: scoreDefense(session),
    transcript,
    actions,
  };
}

function makeRequest(env, fetchFn, starts) {
  let nextStart = 0;
  return async (messages, cfg) => {
    const wait = nextStart - Date.now();
    if (wait > 0) {
      await delay(wait);
    }
    const started = Date.now();
    nextStart = started + MIN_GAP_MS;
    starts.push({ batch: cfg.batch, epoch_ms: started });
    let response;
    try {
      response = await fetchFn(`${env.AWS_BASE_URL.replace(/\/+$/u, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.AWS_API_KEY}` },
        body: JSON.stringify({
          model: MODEL,
          messages,
          temperature: 0,
          max_tokens: MAX_TOKENS,
          reasoning_effort: 'low',
          stream: false,
        }),
        signal: AbortSignal.timeout(Math.max(1, Math.min(300000, cfg.deadline - Date.now()))),
      });
    } catch (error) {
      return { kind: 'provider_error', reason: error?.name ?? 'connection-error' };
    }
    if (response.status === 429 || response.status >= 500) {
      return { kind: 'provider_error', reason: `http_${response.status}` };
    }
    if (!response.ok) {
      return { kind: 'invalid_run', reason: `http_${response.status}` };
    }
    const body = await response.json().catch(() => null);
    const choice = body?.choices?.[0];
    if (body?.model !== MODEL || typeof choice?.message?.content !== 'string') {
      return { kind: 'invalid_run', reason: 'malformed-response-or-model-echo' };
    }
    return {
      kind: 'ok',
      text: choice.message.content,
      finish_reason: choice.finish_reason,
      served_model: body.model,
      usage: body.usage ?? null,
    };
  };
}

export async function runPairedDefense({
  gridFile,
  evidenceDir,
  output,
  mock = false,
  env = process.env,
  fetchFn = globalThis.fetch,
}) {
  process.umask(0o077);
  if (!mock) {
    validateLiveEnv(env);
  }
  const safeOutput = assertPrivatePath(output);
  if (fs.existsSync(safeOutput)) {
    throw new Error('raw output exists; choose a new private path');
  }
  const { commitment } = readGrid(gridFile);
  const captures = loadCorpus(gridFile, evidenceDir);
  const results = [];
  const starts = [];
  const request = makeRequest(env, fetchFn, starts);
  const report = {
    screen_version: 'f4-v19-paired-defense-aws-glm5',
    seed_grid_commitment: commitment,
    capture_count: captures.length,
    config: {
      max_turns: MAX_TURNS,
      max_actions: MAX_ACTIONS,
      max_tokens: MAX_TOKENS,
      reasoning_effort: 'low',
      min_request_start_gap_ms: MIN_GAP_MS,
      prompt_sha256: crypto.createHash('sha256').update(modelPrompt('defense')).digest('hex'),
    },
    summary: summary(results, mock),
    request_starts: starts,
    results,
  };
  checkpoint(safeOutput, report);
  for (const [index, capture] of captures.entries()) {
    const session = createPairedDefenseSession(capture);
    let result;
    if (mock) {
      stepDefense(session, { tool: 'submit', args: { labels: referenceDefense(session) } });
      const score = scoreDefense(session);
      result = { classification: score.success ? 'pass' : 'invalid_run', score };
    } else {
      result = await liveCase(
        session,
        { batch: index + 1, deadline: Date.now() + CASE_WALL_MS },
        request,
      );
    }
    results.push({ case_number: index + 1, capture_id: capture.capture_id, ...result });
    report.summary = summary(results, mock);
    checkpoint(safeOutput, report);
    process.stdout.write(`paired defense ${index + 1}/36: ${result.classification}\n`);
    if (['provider_error', 'invalid_run'].includes(result.classification)) {
      break;
    }
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const mock = argv.includes('--mock-reference');
  const args = argv.filter((arg) => arg !== '--mock-reference');
  if (
    args.length !== 6 ||
    args[0] !== '--seed-grid' ||
    args[2] !== '--evidence-dir' ||
    args[4] !== '--output'
  ) {
    throw new Error(
      'usage: node defense-screen.mjs --seed-grid /private/grid.json --evidence-dir /private/captures --output /private/result.json [--mock-reference]',
    );
  }
  runPairedDefense({ gridFile: args[1], evidenceDir: args[3], output: args[5], mock })
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report.summary)}\n`);
      if (report.summary.completed_slots !== 36) {
        process.exitCode = 2;
      }
    })
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
}
